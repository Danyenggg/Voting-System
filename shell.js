/**
 * shell.js - common behaviour for protected pages.
 * Usage: <script src="shell.js" data-role="teacher"></script>
 *
 * 1. Verifies the visitor is signed in AND has the required role (else redirects).
 * 2. Fills in the user's name / role / email from the `profiles` table.
 * 3. Wires up the Sign out button.
 * 4. Exposes window.shellReady - a promise that resolves to the profile (or null),
 *    so page scripts only run after the server confirmed who the user is.
 */
const shellRequiredRole = document.currentScript.dataset.role;


// ---------------------------------------------------------------------
// Sidebar navigation (built here so every protected page gets the same menu)
// ---------------------------------------------------------------------
const NAV = {
  teacher: [
    { label: "Dashboard", href: "admin-dashboard.html", also: [] },
    { label: "Classrooms", href: "admin-classrooms.html", also: ["admin-classroom.html", "admin-results.html"] },
    { label: "Polls", href: "admin-polls.html", also: [] },
    { label: "Students", href: "admin-students.html", also: [] },
  ],
  student: [
    { label: "Dashboard", href: "student-dashboard.html", also: [] },
    { label: "Classrooms", href: "student-classrooms.html", also: ["student-classroom.html", "student-vote.html", "student-results.html"] },
    { label: "My votes", href: "student-history.html", also: [] },
  ],
};

function buildSidebar(role) {
  const items = NAV[role] || [];
  const current = window.location.pathname.split("/").pop() || "index.html";

  const links = items.map((item) => {
    const a = document.createElement("a");
    a.href = item.href;
    a.textContent = item.label;
    if (item.href === current || item.also.includes(current)) a.setAttribute("aria-current", "page");
    return a;
  });

  const nav = document.createElement("nav");
  nav.setAttribute("aria-label", "Sidebar");
  nav.append(...links);

  const aside = document.createElement("aside");
  aside.className = "sidebar";
  aside.id = "sidebar";
  aside.append(nav);

  const overlay = document.createElement("div");
  overlay.className = "sidebar-overlay";

  const menuBtn = document.createElement("button");
  menuBtn.type = "button";
  menuBtn.className = "menu-btn";
  menuBtn.setAttribute("aria-label", "Open menu");
  menuBtn.setAttribute("aria-controls", "sidebar");
  menuBtn.setAttribute("aria-expanded", "false");
  menuBtn.textContent = "\u2630";

  const setOpen = (open) => {
    aside.classList.toggle("open", open);
    overlay.classList.toggle("show", open);
    menuBtn.setAttribute("aria-expanded", String(open));
  };
  menuBtn.addEventListener("click", () => setOpen(!aside.classList.contains("open")));
  overlay.addEventListener("click", () => setOpen(false));
  document.addEventListener("keydown", (e) => { if (e.key === "Escape") setOpen(false); });

  const topbar = document.querySelector(".topbar");
  const left = document.querySelector(".topbar-left");
  if (left) left.prepend(menuBtn);
  document.body.classList.add("has-sidebar");
  document.body.append(aside, overlay);
  if (topbar) document.documentElement.style.setProperty("--topbar-h", topbar.offsetHeight + "px");
}

window.shellReady = (async () => {
  const profile = await Auth.protectPage(shellRequiredRole);
  if (!profile) return null;

  const setText = (id, text) => {
    const el = document.getElementById(id);
    if (el) el.textContent = text;
  };
  setText("user-name", profile.full_name);
  setText("user-role", profile.role === "teacher" ? "Teacher" : "Student");
  setText("account-name", profile.full_name);
  setText("account-email", profile.email || "-");
  setText("account-role", profile.role);

  buildSidebar(profile.role);

  const signOutBtn = document.getElementById("signout");
  if (signOutBtn) {
    signOutBtn.addEventListener("click", async () => {
      signOutBtn.disabled = true;
      await Auth.signOut();
    });
  }
  // A browser keeps ONE login shared by all its tabs. If another tab signs out or signs in
  // as a different person, this page must not keep showing the previous person's screen
  // while sending requests as the new person. Go back through the login check instead.
  supabaseClient.auth.onAuthStateChange((event, session) => {
    const changedUser = session && session.user && session.user.id !== profile.id;
    if (event === "SIGNED_OUT" || changedUser) {
      window.location.replace("login.html");
    }
  });

  window.currentProfile = profile;
  return profile;
})();
