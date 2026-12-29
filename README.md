# TwitchCaster

A simple front-end server for casting Twitch videos to your Chromecast

## Getting Started

1) Pull down the repository
2) Build the project using Go
3) Copy `configuration.example.json` to `configuration.json` (next to the executable) and populate it with your Twitch User ID, Application Client ID & Secret (Generated here: https://dev.twitch.tv/console), an admin password for the web GUI, and at least one Chromecast device: a display `name`, its `castName` (the exact device name in the Google Home app), and `qualityMax`. Devices are found by name over mDNS, so they don't need static IPs, but the server must be on a network where it can see their announcements. `configuration.json` is gitignored so your credentials stay out of version control.
4) Run the executable and access the server in your browser (http://localhost:3010/gui/twitch-channel-list)

### Installing it as a phone app

The channel list ships a web app manifest, so it installs to the home screen as a
standalone app. Open it over **HTTPS** (the manifest and icons are served fine over
plain HTTP, but Chrome only offers installation on a secure origin), then use
Chrome's ⋮ menu → **Add to Home screen** / **Install app**. Android builds a WebAPK
from it: its own launcher icon, no browser chrome, and no address bar.

### Changing the volume

While something is on air, − / + in the on-air bar change the selected device's
own volume by 5%. They only appear for devices that let Cast control their volume;
ones that leave it to the TV or soundbar report it as fixed, so use the remote there.

### Adjusting audio sync

While something is on air, tap the sliders icon next to Stop to show the audio
sync controls. − / + move the audio 50 ms earlier or later (up to 1 second), and
Reset clears it. The icon has a dot when the room has a saved offset. The TV rebuffers
briefly on each change. The setting is saved per room in `av-sync.json` next to
the executable, and only applies to devices using the custom receiver.

### Prerequisites

This project will require Streamlink (https://streamlink.github.io/) to be installed and in your PATH
