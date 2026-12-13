# Connect TrainingPeaks to Claude: setup guide

This takes about 5 minutes, once. After that you can ask Claude about your training plan, your fitness and form, and your coach's comments.

**You need:**
- **TrainingPeaks Premium**
- The **Claude Desktop app** on a Mac or Windows computer. If you don't have it yet, do step 1 of the [Garmin guide](SETUP.md). This doesn't work on the claude.ai website or in the phone app.

TrainingPeaks has no direct way for apps to read your data. This extension uses two things you already have with Premium:
- your **calendar link**, for upcoming workouts, which TrainingPeaks keeps up to date (changes show up within a day)
- an **export** of your training history, which you redo now and then

## Step 1: Copy your TrainingPeaks calendar link
1. Open **[app.trainingpeaks.com](https://app.trainingpeaks.com)** and sign in.
2. Click your **name** (top right), then **Settings → Account → Calendar**.
3. Copy the calendar link. It starts with `webcal://`.

Need pictures? TrainingPeaks' own help page shows where it is: [Sync your TrainingPeaks calendar](https://help.trainingpeaks.com/hc/en-us/articles/204072184).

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
   - **Export folder:** leave it **empty**. It then uses your Downloads folder.
4. Save, and make sure the extension is switched **on**.

## Step 4: Export your training history
1. Open **[app.trainingpeaks.com](https://app.trainingpeaks.com)**, click your **name** (top right), then **Settings**, and scroll down to **Export Data**.
2. Choose the **last 12 months**. TrainingPeaks doesn't allow more than that at once.
3. Export **Workout Summary** and **Custom Metrics**. You don't need **Workout Files**: it's very large and not used.
4. The files land in your **Downloads** folder.

Need pictures? TrainingPeaks' own help page shows where it is: [Data Export](https://help.trainingpeaks.com/hc/en-us/articles/204985370-Data-Export).

That's all. You don't need to open, unzip or move them, because the extension finds the exports by itself.

**On a Mac:** the first time Claude reads your exports, your Mac may ask whether Claude may access your Downloads folder. Click **Allow**.

## Step 5: Try it
Start a new chat in Claude and ask, for example:
- "What's on my training plan this week?"
- "How are my fitness, fatigue and form trending?"
- "What did my coach say about last week's workouts?"
- "Compare the workouts I planned with what I actually did last month."

The first time, Claude asks for permission to use TrainingPeaks. Choose **Allow** (or "Always allow").

## Keeping it up to date
- **Upcoming workouts** update by themselves through the calendar link, usually within a day of a change. TrainingPeaks shares about 5 days back and 14 days ahead.
- **Training history** is only as new as your last export. Do step 4 again whenever you want Claude to see your latest training, for example once a week. A short period, such as the last 2 weeks, is enough: older exports in the folder still count for the earlier history. Claude tells you when your export is getting old.
- **Completed workouts:** if you also use the Garmin extension, Claude sees those live from Garmin, without any export.

## If something goes wrong

| What you see | What to do |
|---|---|
| Claude says no calendar link is set up, or it wasn't accepted | Copy the link again (step 1). In Claude Desktop, open **Settings → Extensions → TrainingPeaks**, paste it, save, and switch the extension off and on. |
| Claude says no export was found | Do step 4 again. Check that the files (named **WorkoutExport-…** and **MetricsExport-…**) are in your Downloads folder, or in the folder set in the extension's **Export folder** setting. |
| Claude says it can't open the export folder (Mac) | Open **System Settings → Privacy & Security → Files and Folders → Claude** and turn on **Downloads**. |
| Claude's fitness numbers differ a little from TrainingPeaks | Normal. They're calculated from your export, and they start low at the beginning of the exported period. A full 12-month export gives the closest match. |

**Privacy:**
- The extension runs on your computer, and there is no server of ours in between.
- It only opens TrainingPeaks' own export files (**WorkoutExport-…** and **MetricsExport-…**). Every other file in the folder is left alone.
- When you ask Claude something, the TrainingPeaks data needed to answer goes to Claude (Anthropic), under your own Claude account.
