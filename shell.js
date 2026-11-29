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
