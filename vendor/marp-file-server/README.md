# MARP File Server

<!-- marp:brand start -->
<!-- Canonical source: MARP/README.md. Do not edit this block in a component repository;
     edit it here and run `marp harness sync`. -->

<p align="center">
  <strong>MARP</strong> is the Marine Analysis and Reporting Platform. It carries an ocean
  survey from the video a dive brings home through to the science: annotation, review,
  machine-learning assistance, processing and reporting, on a platform an organisation
  hosts for itself.
</p>

<p align="center">
  <a href="https://github.com/MarineAppliedResearch/MARP">Umbrella</a> &middot;
  <a href="https://github.com/MarineAppliedResearch/MARP_API">API</a> &middot;
  <a href="https://github.com/MarineAppliedResearch/marp-video-player">Video player</a> &middot;
  <a href="https://github.com/MarineAppliedResearch/marp-inference-worker">Inference worker</a> &middot;
  <a href="https://github.com/MarineAppliedResearch/marp-jellyfin">Video server</a>
</p>
<!-- marp:brand end -->

<p align="center">
  Stores MARP's files: survey pictures, map tiles, training datasets, models and more.<br>
  MARP decides what is kept, where, and for how long.
</p>

<p align="center">
  <img alt="Project status" src="https://img.shields.io/badge/status-internal%20production%20%7C%20active%20development-05b9c8">
  <img alt="Platforms" src="https://img.shields.io/badge/platforms-Windows%20%7C%20Linux-2ea043">
  <img alt="Runtime dependencies" src="https://img.shields.io/badge/npm%20dependencies-none-2ea043">
  <img alt="License" src="https://img.shields.io/badge/license-Apache%202.0-a7ec35">
</p>

<p align="center">
  <img src="assets/readme/marp-logo.png" alt="MARP logo" width="520">
</p>

## Where it fits in MARP

MARP takes a survey from the dive video to the science. A biologist annotates the video, models find animals and habitat in it, people review what the models found, and MARP turns the result into data and maps. Every step makes files, and this server is where they are kept.

| Part of MARP | What it does | What it has to do with this server |
| --- | --- | --- |
| [MARP API](https://github.com/MarineAppliedResearch/MARP_API) | The database, the web pages and every decision | Decides what is stored here, and vouches for who is signed in |
| [Inference worker](https://github.com/MarineAppliedResearch/marp-inference-worker) | Runs and trains models on a GPU | Fetches datasets and models, and sends back results |
| [Video server](https://github.com/MarineAppliedResearch/marp-jellyfin) | Stores and streams dive video | None. Dive video stays there |
| [Video player](https://github.com/MarineAppliedResearch/marp-video-player) | Plays dive video frame by frame in the browser | None |
| **MARP File Server** | Stores every other large file | |

The [MARP umbrella repository](https://github.com/MarineAppliedResearch/MARP) sets up the whole platform and is the place to start if you are new to it.

### What it holds

| Files | Made by | Kept |
| --- | --- | --- |
| Pictures of animals and habitat, cut from the video | MARP | Can be made again |
| Map tiles | Map services | Can be fetched again |
| Training datasets | MARP | Until deleted |
| Trained models | GPU workers | Forever |
| Model results and training checkpoints | GPU workers | Results forever, checkpoints for a while |
| Raw files from the ROV | Biologists | Forever |
| Species pictures | Biologists | Forever |

### Where it is up to

The server works, and MARP can keep all of the files above on it. The plan and the reasons behind it are in [MARP#40](https://github.com/MarineAppliedResearch/MARP/issues/40).

## What it does

- **Holds MARP's files on their own server,** so the MARP API does not have to. One MARP can use several, for more room or to share the work.
- **Runs on Windows and on Linux,** as the same program.
- **Joins MARP by itself.** Give it MARP's address and it phones home. An administrator there decides whether to use it.
- **Can work for several MARPs.** Each has an area of its own, and none can see another's files.
- **Uses MARP's sign-in.** There are no separate accounts and no expiring links. Signing out of MARP reaches this server within 30 seconds.
- **Checks every upload.** A file that arrives cut short is refused, and so is one that does not match the sha256 sent with it.
- **Carries on after a broken connection.** A large upload picks up where it stopped, even after either side restarts.
- **Keeps originals for good.** Files that cannot be made again, such as raw ROV files and models, are never removed to save space, and a size limit on them is refused. They can be backed up to other drives.
- **Keeps to the limits MARP sets.** Files that can be made again, such as map tiles, may have a size limit, alone or shared between kinds. Past it, the oldest or least viewed go until 90% of it is used, and MARP can ask which ones went. The disk space is given back within minutes. While files pour in without a pause, it can run about a gigabyte behind.
- **Looks after itself.** If the storage engine stops, it is started again.

## Getting started

Needs Node 22 or later, and nothing else. All of it is in this repository, the storage engine included, so nothing is downloaded and it can be set up with no internet. Expect about a second more the first time it starts, while the engine is unpacked.

```bash
cp .env.example .env        # then fill in the two values it asks for
npm start
```

The two values are:

| Setting | What it is |
| --- | --- |
| `MARP_URL` | The address of your MARP |
| `MARP_FILES_DATA` | The folder to keep the files in |

`.env.example` explains the rest. When it starts, it joins that MARP and waits. On MARP's admin page, under **File storage**, choose **Use**.

In development this server runs on the same computer as MARP. On a computer of its own, set `MARP_FILES_HOST=0.0.0.0`. It then makes a certificate for itself, and MARP remembers it. Give it a real one when browsers are to fetch files from it directly.

## The API

A running file server documents itself, the way MARP does. No sign-in is needed.

| Address | What is there |
| --- | --- |
| `/api-docs` | Every request, who may make it, what to send and what comes back |
| `/openapi.json` | The same, for programs |
| `/developer-docs` | How the code is put together |

They are drawn from the code that answers the requests, so they always match the version that is running.

What the API covers:

- **Files:** store, fetch whole or in part, delete, list, and ask about or delete thousands at once.
- **Uploads:** send a large file in as many goes as it takes, and carry on after a broken connection.
- **Kinds and limits:** what is kept for good, what has a size limit, and which files were removed to stay within one.
- **MARPs:** the ones this server works for, and which it phones.
- **Backups:** where they go, which files go there, and putting lost files back.
- **The server:** its disk, its storage engine and its backups.

## The MARPs it works for

| Command | What it does |
| --- | --- |
| `npm run marps` | Lists them, and how the last call to each went |
| `npm run marps -- add https://192.0.2.10:3000` | Works for one more. An administrator there then has to use it |
| `npm run marps -- phone <id> on` or `off` | Whether it phones that MARP every few seconds |
| `npm run marps -- moved <id> <address>` | The same MARP, at a new address |
| `npm run marps -- trust <id>` | That MARP's certificate was changed on purpose |
| `npm run marps -- manage <id>` | That MARP manages this server from now on, instead of the one that does |
| `npm run marps -- remove <id>` | Stops working for it, once it has no files here |

The first MARP it joined can do all of this from its admin page too. Each MARP's files, limits and backups are its own.

## Backups

Backups are set up on MARP's admin page, under **File storage**. Add a drive or a folder on the file server's computer, then tick which files go there. There can be several, and different files can go to each.

- **Any drive this computer has will do:** an external one, one on the network, or Google Drive once Google's own program is installed. This server never talks to Google itself.
- **Backups are ordinary files in ordinary folders,** in `MARP backup` inside the folder you chose. They can be read without this program.
- **A new file is copied as soon as it is stored,** and checked as it is written.
- **A drive that is unplugged holds nothing up.** What it missed is copied when it is back, even under another drive letter.
- **A file deleted or replaced in MARP stays in the backup for 30 days.**
- **Restoring puts back files this server has lost,** and never replaces a good one. After this server is rebuilt, choose the same folder: MARP's page offers to carry on with the backup there.

Three things to know:

- **MARP's database is not included.** It is not kept here, and needs a backup of its own.
- **Google Drive** says no more is free than there is on this computer's own disk, whatever your account has. Files wait on that disk until they are sent, so copying stops for a while when it is nearly full.
- **As a service,** this server may not see drives that belong to somebody's sign-in, such as Google Drive or a network drive with a letter.

| Command | What it does |
| --- | --- |
| `npm run backups` | Lists where backups go, and how each is |
| `npm run backups -- check` | Reads every copy and checks it is undamaged |
| `npm run backups -- restore` | Puts back files the server no longer has |
| `npm run backups -- deleted` | Lists what was deleted or replaced lately |
| `npm run backups -- restore-deleted <kind> <path>` | Puts one of those back |

## Looking after itself

```
npm run service -- install    # once. Windows or Linux asks you to allow it
```

After that nobody has to sign in to the computer for it:

- **It starts with the computer,** without anybody signed in, and starts again if it ever stops. On Windows, when it listens to more than its own computer, this also lets others through the firewall to its port.
- **It keeps itself up to date.** MARP carries a whole copy of this program. When MARP has a newer one, the file server fetches it from there, checks every file, waits for a quiet moment and changes to it. That takes a few seconds. Only the MARP that manages it is listened to. Between two computers this needs https, which MARP has by default.
- **It goes back by itself.** A new version that does not start, or that MARP does not answer, is given up, and the one before it runs again. MARP's admin page says why.
- **It tells MARP how it is,** so a problem shows there.

`npm run service -- status` shows the service and `remove` takes it away. No files are touched. `MARP_FILES_UPDATES=no` in `.env` leaves updating to you. In the data folder, `server.log` is what the file server says and `keeper.log` what the part that looks after it says.

## Built on

The storage engine is [SeaweedFS](https://github.com/seaweedfs/seaweedfs), used unchanged under the Apache 2.0 licence. It comes with this repository, in `vendor/seaweedfs`, for Windows and for Linux. It runs hidden behind this server and cannot be reached from the network. See [NOTICE](NOTICE).
