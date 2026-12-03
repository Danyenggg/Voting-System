/**
 * results-export.js - download poll results as CSV or PDF (teacher only).
 * Everything is built in the browser from data the teacher is already allowed to read.
 * Anonymous polls export totals and participation only - the choices of individual
 * students do not exist in the database, so they cannot appear in a file either.
 *
 * `data` shape:
 *   { question, classroomName, phaseLabel, anonymous, exportedAt (Date),
 *     rows: [{label, votes, pct}], total, voted, members,
 *     voters: [{name, email, choice}] | null,   // null for anonymous polls
 *     notVoted: [{name, email}] }
 */
const ResultsExport = (() => {
  const pct = (n) => n.toFixed(1) + "%";

  // ---------- CSV ----------
  /** Quote a value; neutralise spreadsheet formulas (=, +, -, @) so a name cannot run code in Excel. */
  function cell(value) {
    let text = value === null || value === undefined ? "" : String(value);
    if (/^[=+\-@\t\r]/.test(text)) text = "'" + text;
    return '"' + text.replace(/"/g, '""') + '"';
  }

  function download(filename, blob) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 2000);
  }

  const safeName = (text) => text.replace(/[^a-z0-9]+/gi, "-").replace(/^-|-$/g, "").slice(0, 40) || "poll";

  function csv(data) {
    const lines = [];
    const add = (...cols) => lines.push(cols.map(cell).join(","));
    add("Poll", data.question);
    add("Classroom", data.classroomName);
    add("Status", data.phaseLabel);
    add("Voting type", data.anonymous ? "Anonymous" : "Named");
    add("Exported", data.exportedAt.toLocaleString());
    add("");
    add("Option", "Votes", "Percentage");
    data.rows.forEach((r) => add(r.label, r.votes, pct(r.pct)));
    add("Total votes", data.total, data.total ? "100.0%" : "0.0%");
    add("");
    add("Participation", data.voted + " of " + data.members + " students voted");
    add("");
    if (data.voters) {
      add("Student", "Email", "Voted for");
      data.voters.forEach((v) => add(v.name, v.email, v.choice));
    } else {
      add("Individual choices are not available: this poll is anonymous.");
    }
    if (data.voters) {
      add("");
      add("Did not vote", "Email");
      data.notVoted.forEach((v) => add(v.name, v.email));
    }

    // BOM so Excel opens accented names correctly
    const blob = new Blob(["\ufeff" + lines.join("\r\n")], { type: "text/csv;charset=utf-8" });
    download("results-" + safeName(data.question) + ".csv", blob);
  }

  // ---------- PDF ----------
  function pdf(data, chartCanvas) {
    if (!window.jspdf || !window.jspdf.jsPDF) {
      throw new Error("PDF library not loaded");
    }
    const doc = new window.jspdf.jsPDF({ unit: "mm", format: "a4" });
    const W = 210, margin = 16, usable = W - margin * 2;
    let y = margin;

    const ensure = (needed) => {
      if (y + needed > 285) { doc.addPage(); y = margin; }
    };
    const write = (text, size = 11, bold = false, color = [17, 24, 39]) => {
      doc.setFont("helvetica", bold ? "bold" : "normal");
      doc.setFontSize(size);
      doc.setTextColor(...color);
      doc.splitTextToSize(String(text), usable).forEach((line) => {
        ensure(size * 0.5);
        doc.text(line, margin, y);
        y += size * 0.48;
      });
      y += 1.5;
    };

    // Header band
    doc.setFillColor(29, 78, 216);
    doc.rect(0, 0, W, 14, "F");
    doc.setTextColor(255, 255, 255);
    doc.setFont("helvetica", "bold");
    doc.setFontSize(12);
    doc.text("Classroom Voting System - Poll results", margin, 9);
    y = 24;

    write(data.question, 16, true);
    write("Classroom: " + data.classroomName, 10, false, [91, 100, 114]);
    write("Status: " + data.phaseLabel + "   |   " + (data.anonymous ? "Anonymous poll" : "Named poll") +
      "   |   Exported " + data.exportedAt.toLocaleString(), 10, false, [91, 100, 114]);
    y += 3;

    // Results table
    write("Results", 13, true);
    const colX = [margin, margin + usable - 55, margin + usable - 22];
    doc.setFont("helvetica", "bold"); doc.setFontSize(10); doc.setTextColor(91, 100, 114);
    doc.text("Option", colX[0], y); doc.text("Votes", colX[1], y); doc.text("%", colX[2], y);
    y += 2; doc.setDrawColor(217, 221, 227); doc.line(margin, y, margin + usable, y); y += 5;
    data.rows.forEach((r) => {
      const lines = doc.splitTextToSize(r.label, usable - 62);
      ensure(lines.length * 5 + 2);
      doc.setFont("helvetica", "normal"); doc.setFontSize(10); doc.setTextColor(17, 24, 39);
      doc.text(lines, colX[0], y);
      doc.text(String(r.votes), colX[1], y);
      doc.text(pct(r.pct), colX[2], y);
      y += lines.length * 5 + 1.5;
    });
    doc.setFont("helvetica", "bold");
    doc.text("Total votes", colX[0], y); doc.text(String(data.total), colX[1], y);
    y += 8;

    // Chart picture (copied onto a white background so it prints cleanly)
    if (chartCanvas && chartCanvas.width) {
      const copy = document.createElement("canvas");
      copy.width = chartCanvas.width; copy.height = chartCanvas.height;
      const ctx = copy.getContext("2d");
      ctx.fillStyle = "#ffffff"; ctx.fillRect(0, 0, copy.width, copy.height);
      ctx.drawImage(chartCanvas, 0, 0);
      const h = Math.min(80, (usable * copy.height) / copy.width);
      ensure(h + 4);
      doc.addImage(copy.toDataURL("image/png"), "PNG", margin, y, usable, h);
      y += h + 6;
    }

    write("Participation: " + data.voted + " of " + data.members + " students voted", 11, true);
    y += 2;

    if (data.voters) {
      write("Who voted for what", 13, true);
      data.voters.forEach((v) => write(v.name + "  -  " + v.choice, 10));
    } else {
      write("Individual choices are not recorded for anonymous polls.", 10, false, [91, 100, 114]);
    }
    if (data.notVoted.length) {
      y += 2;
      write("Did not vote (" + data.notVoted.length + ")", 13, true);
      data.notVoted.forEach((v) => write(v.name, 10));
    }

    doc.save("results-" + safeName(data.question) + ".pdf");
  }

  return { csv, pdf };
})();
