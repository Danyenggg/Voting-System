# Classroom Voting System

A real-time classroom voting web application. Teachers create classrooms and polls; students join with a code and vote. Built with plain **HTML, CSS and JavaScript**, **Supabase** (Auth, PostgreSQL, Realtime) and **Chart.js**.

Developed as a 4th-year Information Technology project.

## Features

**Teacher**
- Register with a secret teacher invite code (checked on the server)
- Create, edit and delete classrooms; unique join codes; regenerate a code; remove students
- Create polls (multiple choice or Yes/No), anonymous option, schedule start and end, choose when students may see results
- Activate and close polls; automatic closing at the end time
- Live results with bar and pie charts, participation statistics, CSV and PDF export
- Controlled corrections (remove a vote, reset a poll) that need a written reason and are logged
- Dashboard with students, classrooms, active polls, completed polls, votes and charts; search and filter polls

**Student**
- Register, join a classroom with its code
- See active polls, vote once per poll with a confirmation step, change a vote (named polls, until closing)
- See results when the teacher allows it; voting history with search and filters

## Security in one minute

- **One vote per student per poll** is enforced by the database (a primary key on `vote_receipts`), not by the website.
- **Row Level Security (RLS)** on every table; students and teachers only see what belongs to them.
- Students cannot insert, change or delete votes directly. Voting goes through the `cast_vote` function, which checks every rule inside one transaction.
- **Anonymous polls** store no student identity with the vote, and the teacher cannot read who voted.
- **Audit log** (append-only) records poll, vote and correction events.
- Only the **publishable** key is in the website. The secret / service-role key is never used.

## Project structure

All files are in one folder so they can be uploaded to GitHub Pages from a phone.

| Files | Purpose |
|---|---|
| `index.html`, `login.html`, `register.html` | Entry, sign in, sign up |
| `admin-*.html` / `admin-*.js` | Teacher pages: dashboard, classrooms, classroom polls, results, all polls, students |
| `student-*.html` / `student-*.js` | Student pages: dashboard, classrooms, classroom polls, vote, results, history |
| `style.css` | Design system (blue, white, light gray) |
| `supabaseClient.js` | Supabase connection and friendly error messages |
| `auth.js`, `shell.js` | Sign-up/in logic, page protection, sidebar |
| `ui.js`, `common.js` | Shared interface helpers |
| `results.js`, `results-export.js` | Live charts and CSV/PDF export |
| `database.sql` | Complete database setup (tables, security, functions) |

## Setup

1. Create a new project at [supabase.com](https://supabase.com).
2. Open **SQL Editor**, paste the contents of `database.sql`, and run it.
3. Set your teacher invite code (at least 8 characters), in the SQL Editor:
   `select private.set_teacher_invite_code('YOUR-SECRET-CODE');`
4. **Authentication → Providers → Email:** turn off "Confirm email" for testing (or configure email and add your site URL under URL Configuration).
5. In `supabaseClient.js`, set `SUPABASE_URL` and `SUPABASE_PUBLISHABLE_KEY` (Project Settings → API). Use the **publishable** key only.
6. Upload all files to a GitHub repository and enable **Settings → Pages → Deploy from branch → main / root**.
7. Open the site and register. Teachers need the invite code from step 3.

## Database diagram

```mermaid
erDiagram
  PROFILES ||--o{ CLASSROOMS : teaches
  PROFILES ||--o{ CLASSROOM_MEMBERS : joins
  CLASSROOMS ||--o{ CLASSROOM_MEMBERS : has
  CLASSROOMS ||--o{ POLLS : contains
  POLLS ||--o{ POLL_OPTIONS : offers
  POLL_OPTIONS ||--|| POLL_VOTE_COUNTS : "live counter"
  POLLS ||--o{ VOTE_RECEIPTS : "who voted"
  PROFILES ||--o{ VOTE_RECEIPTS : voted
  POLLS ||--o{ VOTES : ballots
  POLL_OPTIONS ||--o{ VOTES : chosen
  PROFILES |o--o{ VOTES : "named polls only"
  CLASSROOMS ||--o{ AUDIT_LOGS : history
```

## How voting works

1. The student taps an answer and confirms.
2. The website calls `cast_vote(poll, answer)`.
3. The database checks: signed in, is a student, belongs to the classroom, poll is open now, answer belongs to the poll.
4. It writes a receipt (the unique key blocks a second vote), then the vote (without the student's identity if the poll is anonymous), then updates the live counter and the audit log, all in one transaction.
5. Realtime pushes the new counter to teachers' (and, if allowed, students') result screens.

## Known limitations

- Passwords cannot be reset by teachers from the website (that needs the secret key, which must never be in a website). Use Supabase Authentication, or add email password reset.
- Anonymous polls in very small classes are weak by nature: if only a few students vote, live counts can hint at answers. Use "results after the poll closes" for sensitive polls.
- Exports load the PDF library from a CDN, so they need an internet connection.
