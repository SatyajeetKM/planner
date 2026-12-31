# Planner connector for Claude

A small service that lets Claude read, add, change and move tasks in the planner, even while the planner is closed. It runs on Cloudflare's free plan.

## How it is protected

- **Your Google sign-in is the only way in.** When Claude connects, you sign in with Google. The published [`firestore.rules`](../firestore.rules) accept only your account, so anyone else is refused.
- **There is no master key.** The connector acts as you, through the same rules as the website. It has no service account key and no secret of its own, so nothing here has to be kept out of the repository.
- **Sign-ins go only to Claude.** Any other app is refused before it can ask you anything.
- **Few abilities.** It can read tasks with their details, add a task, change a task, link a task to one that has to be done first, and reorganize tasks (another section, under another task, or another order). It has no tool to delete, or to read the Notes tab, events, routines or the problem log.
- **What is stored.** Cloudflare KV holds the sign-in, encrypted with a key that only Claude's token can unlock. Tasks are never stored or logged there. A sign-in ends after 30 days without use.

## What could still go wrong

- Someone who gets into your Claude account can use the connector. Someone who gets into your GitHub or Cloudflare account could change its code, and changed code could reach the whole planner. Turn on two-step verification for all of them, and for Google.
- Text Claude reads elsewhere, such as an email, could try to trick it into changing tasks. Keep Claude's permission for `add_task`, `update_task` and `move_task` on "ask first" if that worries you.

## Setting it up

You need the planner's cloud saving to be on already.

### 1. Put it on Cloudflare

1. Create a free account at <https://dash.cloudflare.com/sign-up> and turn on two-step verification.
2. Open **Workers & Pages**, choose **Create application**, then **GitHub**. Allow access to the `planner` repository only.
3. Pick the `planner` repository and fill in:
   - Name: `planner-connector` (it must be exactly this)
   - Build command: leave empty
   - Deploy command: `npx wrangler deploy`
   - Root directory (it may be under advanced settings): `connector`
4. Choose **Save and Deploy** and wait for it to finish.
5. Copy the address it shows. It looks like `https://planner-connector.YOUR-NAME.workers.dev`.

### 2. Tell Google about the address

1. Open <https://console.cloud.google.com/auth/clients> and pick the planner's project at the top.
2. Open the web client whose ID starts with `721172217985-jif898en`. Firebase usually names it "Web client (auto created by Google Service)".
3. Under **Authorized redirect URIs** (not JavaScript origins), choose **Add URI** and paste your address followed by `/callback`, for example `https://planner-connector.YOUR-NAME.workers.dev/callback`.
4. Choose **Save**. Google can take a few minutes to apply it. Leave everything else as it is.

### 3. Connect Claude

1. In a browser, open <https://claude.ai/customize/connectors>, choose **Add**, then **Add custom connector**.
2. Paste your address followed by `/mcp`, for example `https://planner-connector.YOUR-NAME.workers.dev/mcp`. Leave the sign-in method on OAuth and add it.
3. Choose **Connect**, check that the page is on your own address, choose **Continue with Google**, and pick the account you use in the planner.
4. In a chat, ask: "Add a task to my planner: test the connector".

## Switching it off

- **Claude only:** remove the connector on the same Claude page.
- **Completely:** in Cloudflare, open `planner-connector`, then **Settings**, and delete it. Also remove the `/callback` address from the Google client. The planner itself is not affected.

## For developers

`npm ci && npm test` builds the connector and runs it in Cloudflare's runtime against the Firebase emulators (needs Java). Google's sign-in page is simulated in the tests.
