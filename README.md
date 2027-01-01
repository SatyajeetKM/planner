# Planner

A personal to-do, task and routine planner. It is a single `index.html` file (HTML, CSS and JavaScript) hosted on GitHub Pages.

Data is saved in the browser. After signing in with Google under **Backup & sync**, it is also saved in your own Firebase database and shows on every device. Without signing in, nothing is sent to that database.

## Cloud database

1. In the Firebase console, create a Firestore database and publish [`firestore.rules`](firestore.rules) with your own email in it. Do not commit your email here.
2. Turn on Google under Authentication, and add the site's domain to the authorized domains.
3. Register a web app and put its `apiKey`, `authDomain`, `projectId` and `appId` in `CLOUD_CONFIG` in `index.html`. These are public by design; the rules protect the data. Never put a service account key in this repository.

## Time blocks and Google Calendar

A time block is a planned time for a task. Blocks are saved on the task and stay in the planner. Only if you switch on **Show time blocks in Google Calendar** under **Backup & sync** does each upcoming block also become an event in your main Google Calendar, with the task's title. Switching it off removes the upcoming ones again.

## Knowledge base

Problems, experiments, solutions and decisions are saved like everything else. An experiment is an item of its own that can point to a problem. A procedure is a template made from a solution. Exporting solutions builds the document in the browser and leaves out task and project names.

## Weekly review and health check

Most of the review is worked out from the tasks each time. Three things are noted on a task when they happen, by `trackTask()` in `index.html` and its copy in `connector/src/tasks.js`: due dates moved to a later day, what the task waited for, and since when it is stuck. Your notes, chosen priorities and the numbers on the day you finish a review are saved as one item for each week. A task that is due today or later never counts as forgotten just because nobody touched it.

## Automations

Rules are saved in `rulesById` and are off until you switch them on. They run in the browser while the planner is open, and with cloud saving on only right after a sync. A rule looks at the state of a task, not at clicks, and handles each reason once: `seen` holds what it has handled, so undoing a change does not bring it back. Tasks that a rule adds get an id made from the rule and the date or task, so two devices make the same task. Rules never delete.

**Plan my day** and **Turn notes into tasks** also work in the browser with fixed rules. The planner contacts no AI service: it can write a question for you to copy into an AI, and reads the answer you paste back.

## Claude connector

[`connector/`](connector/) is an optional service that lets Claude read, add, change and move tasks. Its [README](connector/README.md) covers setup, how it is protected and how to switch it off.
