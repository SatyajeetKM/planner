# Planner

A personal to-do, task and routine planner. It is a single `index.html` file (HTML, CSS and JavaScript) hosted on GitHub Pages.

Data is saved in the browser. After signing in under **Backup & sync**, it is also saved in your own Supabase database and shows on every device. Without signing in, nothing leaves the browser.

## Cloud database

1. Create a Supabase project and run [`supabase-setup.sql`](supabase-setup.sql) in its SQL Editor.
2. In Supabase, add one user for yourself and turn off new sign-ups.
3. Put the project URL and the **publishable** key in `CLOUD_URL` and `CLOUD_KEY` in `index.html`, or type them in the planner. Both are public by design. Row Level Security limits every request to the signed-in user's own rows. Never put a secret or `service_role` key in this repository.
