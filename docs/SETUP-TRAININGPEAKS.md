# Connect TrainingPeaks to Claude: setup guide

This takes about 5 minutes, once. After that you can ask Claude about your training plan, your fitness and form, and your coach's comments.

**You need:**
- **TrainingPeaks Premium**
- The **Claude Desktop app** on a Mac or Windows computer. If you don't have it yet, do step 1 of the [Garmin guide](SETUP.md). This doesn't work on the claude.ai website or in the phone app.

TrainingPeaks has no direct way for apps to read your data. This extension uses two things you already have with Premium:
- your **calendar link**, for upcoming workouts, which stays up to date by itself
- an **export** of your training history, which you redo now and then

## Step 1: Copy your TrainingPeaks calendar link
1. Go to **trainingpeaks.com** in your web browser and sign in.
2. Open **Settings → Account → Calendar**.
3. Copy the calendar link. It starts with `webcal://`.

Keep this link private: anyone who has it can see your training calendar.

## Step 2: Download the TrainingPeaks extension
Click this link: **[Download trainingpeaks.mcpb](https://github.com/Sy101/garmin-connector/releases/latest/download/trainingpeaks.mcpb)**

It goes to your **Downloads** folder. If your browser asks whether to keep the file, choose **Keep**.

## Step 3: Install it in Claude
1. Go to your **Downloads** folder and double-click **trainingpeaks.mcpb**. Claude Desktop opens and shows an install window.
   - If nothing happens, open Claude Desktop and go to **Settings → Extensions**. In some versions this is **Settings → Desktop app → Extensions**.
   - Then either drag the file into that window, or use **Advanced settings → Install Extension…** and pick the file.
2. Click **Install**.
3. Fill in the settings:
   - **Calendar link:** paste the link from step 1.
   - **Export folder:** leave it as your **Downloads** folder.
4. Save, and make sure the extension is switched **on**.

## Step 4: Export your training history
1. On trainingpeaks.com, open **Settings → Export Data**.
2. Choose the **last 12 months**. TrainingPeaks doesn't allow more than that at once.
3. Export the **workout summary** and the **metrics**.
4. The files land in your **Downloads** folder.

That's all. You don't need to open, unzip or move them, because the extension finds the newest export by itself.

## Step 5: Try it
Start a new chat in Claude and ask, for example:
- "What's on my training plan this week?"
- "How are my fitness, fatigue and form trending?"
- "What did my coach say about last week's workouts?"
- "Compare the workouts I planned with what I actually did last month."

The first time, Claude asks for permission to use TrainingPeaks. Choose **Allow** (or "Always allow").

## Keeping it up to date
- **Upcoming workouts** update by themselves through the calendar link. TrainingPeaks shares about 5 days back and 14 days ahead.
- **Training history** is only as new as your last export. Do step 4 again whenever you want Claude to see your latest training, for example once a week. Claude tells you when your export is getting old.
- **Completed workouts:** if you also use the Garmin extension, Claude sees those live from Garmin, without any export.

## If something goes wrong

| What you see | What to do |
|---|---|
| Claude says no calendar link is set up, or it wasn't accepted | Copy the link again (step 1). In Claude Desktop, open **Settings → Extensions → TrainingPeaks**, paste it, save, and switch the extension off and on. |
| Claude says no export was found | Do step 4 again. Check that the files are in the folder named in the extension's **Export folder** setting. |
| Claude's fitness numbers differ a little from TrainingPeaks | Normal. They're calculated from your export, and they start low at the beginning of the exported period. A full 12-month export gives the closest match. |

**Privacy:**
- The extension runs on your computer, and there is no server of ours in between.
- To find your exports, it looks at the CSV and ZIP files in the export folder. It ignores everything that isn't a TrainingPeaks export and never sends those files anywhere.
- When you ask Claude something, the TrainingPeaks data needed to answer goes to Claude (Anthropic), under your own Claude account.
