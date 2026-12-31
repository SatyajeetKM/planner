# Planner

A personal to-do, task and routine planner. It is a single `index.html` file (HTML, CSS and JavaScript) hosted on GitHub Pages.

Data is saved in the browser. After signing in with Google under **Backup & sync**, it is also saved in your own Firebase database and shows on every device. Without signing in, nothing is sent to that database.

## Cloud database

1. In the Firebase console, create a Firestore database and publish [`firestore.rules`](firestore.rules) with your own email in it. Do not commit your email here.
2. Turn on Google under Authentication, and add the site's domain to the authorized domains.
3. Register a web app and put its `apiKey`, `authDomain`, `projectId` and `appId` in `CLOUD_CONFIG` in `index.html`. These are public by design; the rules protect the data. Never put a service account key in this repository.

## Claude connector

[`connector/`](connector/) is an optional service that lets Claude read, add, change and move tasks. Its [README](connector/README.md) covers setup, how it is protected and how to switch it off.
