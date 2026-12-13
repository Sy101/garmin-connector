# Connect your Garmin to Claude: setup guide

This takes about 5 minutes, once. After that, you can ask Claude about your workouts, sleep and health, and it reads the answers from your Garmin account.

It works in the **Claude Desktop app** on your computer. It does not work on the claude.ai website or in the phone app.

**You need:**
- A Mac or Windows computer
- Your Garmin Connect email and password

## Step 1: Install Claude Desktop
If you already have it, skip to step 2.
1. Go to **claude.ai/download** and install Claude for your computer.
2. Open it and sign in.

## Step 2: Get your Garmin key
This key lets Claude read your Garmin data. It can only read; it can't change anything.

1. Open **https://connect.garmin.com/app/settings/personalApiToken** in your web browser. Sign in to Garmin if asked.
2. Click **Create Key**.
3. Read and accept the terms.
4. For how long the key lasts, choose **1 year**.
5. Click **Create**, then **copy the key**.

**Garmin shows the key only once.** Keep the page open until step 4 is finished. If you lose the key, no problem: delete it and create a new one.

## Step 3: Download the Garmin extension
1. Click this link: **[Download garmin-connector.mcpb](https://github.com/Sy101/garmin-connector/releases/latest/download/garmin-connector.mcpb)**
2. The file downloads to your **Downloads** folder. If your browser asks whether to keep the file, choose **Keep**.

This link always gives you the newest version. To update later, download it again and repeat step 4.

## Step 4: Install the Garmin extension in Claude
1. Go to your **Downloads** folder and double-click **garmin-connector.mcpb**. Claude Desktop opens and shows an install window.
   - If nothing happens: open Claude Desktop and go to **Settings → Extensions** (in some versions, **Settings → Desktop app → Extensions**). Then either drag the file into that window, or use **Advanced settings → Install Extension…** and pick the file.
2. Click **Install**.
3. When it asks for the **Garmin Personal API key**, paste the key from step 2 and save.
4. Make sure the extension is switched **on**.

## Step 5: Try it
Start a new chat in Claude and ask, for example:
- "How did I sleep this week?"
- "Show my runs from the last month and how my heart rate changed."
- "Compare my Body Battery and stress on training days and rest days."

The first time, Claude asks for permission to use Garmin. Choose **Allow** (or "Always allow").

## Once a year
Garmin emails you about a week before the key expires. When that happens:
1. Do step 2 again to make a new key.
2. In Claude Desktop, open **Settings → Extensions** and click **Garmin Connect**.
3. Paste the new key into its settings and save.
4. Switch the extension **off and on again** (or quit and reopen Claude Desktop), so the new key is used.

## If something goes wrong

| What you see | What to do |
|---|---|
| Claude says the Garmin key was not accepted | The key is mistyped or expired. Make a new one (step 2) and paste it in (see "Once a year"), including switching the extension off and on. |
| Claude doesn't seem to know about Garmin | Check that the extension is switched on in **Settings → Extensions**. Then start a new chat. |
| "Could not reach Garmin" | Check your internet connection and try again. |

**Privacy:** the extension runs on your computer, and there is no server of ours in between. When you ask Claude something, the data it needs goes from Garmin to Claude (Anthropic) to answer you, under your own Claude account and its privacy settings. Your key is kept in your computer's secure storage. To stop it, delete the key on the Garmin page from step 2, or remove the extension in Claude.
