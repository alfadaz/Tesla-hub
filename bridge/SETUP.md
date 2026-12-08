# WhatsApp bridge – setup guide (Windows)

The bridge runs WhatsApp on your always-on PC, linked to your phone the same way WhatsApp Web is. The Car Hub then shows your chats and sends messages through it, so it never needs to load WhatsApp Web.

**Time needed:** about 20–30 minutes, one time only.
**You'll need:** the PC, your phone with WhatsApp, and about 500 MB of free disk space.

> **Before you start:** this uses an unofficial WhatsApp tool. That's against WhatsApp's terms, so there's a small risk WhatsApp bans your number. The PC will also hold a copy of your messages, so keep the bridge password private.

---

## Part 1 – Prepare the PC

1. **Stop the PC from sleeping.** Go to **Settings → System → Power** (it may be called **Power & battery**). Set "When plugged in, put my device to sleep after" to **Never**. Turning the screen off is fine.
2. **Install Node.js.** Go to **nodejs.org**, download the **LTS** version for Windows and run the installer. Keep all the default options; you don't need the optional "tools for native modules".

## Part 2 – Put the bridge files on the PC

3. Download **bridge.zip**, the file Claude sent. Alternatively, on github.com/alfadaz/Tesla-hub, press **Code → Download ZIP** and use the `bridge` folder inside it.
4. Right-click the zip, choose **Extract All**, and extract it so the files end up in **`C:\CarHubBridge`**. In that folder you should see `server.js`, `package.json`, `start.bat` and the other files.

## Part 3 – Install and link WhatsApp

5. Open **PowerShell**: press Start, type `PowerShell` and open it. Then type:
   ```
   cd C:\CarHubBridge
   npm install
   ```
   This takes a few minutes, because it also downloads the browser WhatsApp runs in.
   *If you see "running scripts is disabled on this system", type `npm.cmd install` instead. Do the same for every `npm` command below.*

6. Start the bridge:
   ```
   npm start
   ```
   After a short wait, a **QR code** appears in the window. The window also shows a link starting with `http://localhost:3210/pair?key=…`. If the QR code looks squashed, open that link in a browser on the PC instead.

7. On your phone, open **WhatsApp → Settings → Linked devices → Link a device** and scan the QR code.

8. Wait until the window says **"WhatsApp ready as +44…"**. Then find the line **"Bridge password (enter this in the Car Hub): …"**, and write the password down or copy it somewhere safe. It's also saved in `C:\CarHubBridge\config.json`.

9. Press **Ctrl + C** in the window to stop the bridge for now.

## Part 4 – Make it start automatically

10. Open PowerShell **as administrator**: press Start, type `PowerShell`, right-click it and choose **Run as administrator**. Then type:
    ```
    cd C:\CarHubBridge
    powershell -ExecutionPolicy Bypass -File .\install-autostart.ps1
    ```
    It should say **"Done. The bridge is running in the background…"**. From now on, it starts whenever Windows starts, even if nobody signs in.

11. Check it's running: open a browser on the PC and go to **http://localhost:3210**. It should say *"Car Hub WhatsApp bridge is running."*

## Part 5 – Let the car reach the PC (Tailscale)

12. Install **Tailscale** from **tailscale.com/download**. Sign in when asked; you can use a Google, Microsoft or GitHub account. It's free.
13. Click the Tailscale icon by the clock (you may need the **^** arrow to see it). Open **Settings** (or **Preferences**) and turn on **Run unattended**. This keeps Tailscale connected after a restart.
14. In the **administrator PowerShell** window, type:
    ```
    tailscale funnel --bg 3210
    ```
    - The first time, it prints a web link asking you to **enable Funnel** (and HTTPS). Open the link, approve, then run the same command again.
    - It then shows an address like **`https://your-pc.tailabc123.ts.net/`**. That's your bridge address, so copy it.
15. Test it from your phone **with Wi-Fi turned off**: open that address in a browser. It should say *"Car Hub WhatsApp bridge is running."*

## Part 6 – Connect the Car Hub

16. In the car, open the hub. In the WhatsApp panel, tap **Edit**.
17. Under **WhatsApp bridge**, enter the **address** from step 14 and the **password** from step 8, then tap **Test & save**. It should say **"✅ Connected as +44…"**.
18. Tap **Done**. The panel now shows your recent chats.

---

## Using it

- **Open a chat:** tap any chat, or one of your favourite contacts.
- **Quick replies:** tap a quick-reply button **twice** to send it. The first tap gets it ready; the second tap sends it. This stops accidental sends.
- **Type a message:** use the box at the bottom and press **Send** or **Enter**.
- **Reading marks messages as read:** opening a chat marks it as read on your phone too, just like WhatsApp Web.
- **If the PC can't be reached,** the hub shows a warning and goes back to opening WhatsApp Web, so you can still message.

## Talk to text

Tap **🎤** next to the message box (or the Spotify search box), speak, then tap it again. The PC turns your speech into text and puts it in the box, so you can check it before tapping **Send**. Recordings stop automatically after 45 seconds.

- **The car's microphone:** browser microphone access needs a car with the **AMD Ryzen** screen computer and software **2026.26 or later**. The first time, the car asks for permission; choose **Allow**.
- **Everything stays on your PC:** the speech is turned into text there, not sent anywhere else.
- **First start:** the first time the bridge starts with talk to text, it downloads the speech model (about 80 MB) in the background. That takes a minute or two, and `bridge.log` says **"Talk to text ready."** when it's done.

## Spotify sign-in

Once the bridge is set up in the hub, your PC also keeps your **Spotify sign-in**. Connect Spotify once in any browser and the PC takes it over. Every browser with the bridge set up is then signed in automatically, and the car stays signed in even after its browser data is cleared (once you've entered the bridge password again). It's saved in `spotify.json` in the bridge folder; tapping ⚙ twice in the hub's Spotify panel removes it.

## Choosing the read-aloud voice

By default the bridge reads messages in the first British voice Windows offers it. To pick a different one:

1. Look in `bridge.log` for the line **"Voices the bridge can use: …"**.
2. Open `config.json` in Notepad and add a `"voice"` line with part of the voice's name, for example:
   ```
   {
     "password": "…",
     "port": 3210,
     "voice": "George"
   }
   ```
3. Restart the bridge. The log then says **"Read-aloud voice ready: …"** with the voice it chose.

Windows' newer "natural" voices (like *Sonia (Natural)*) are only available to Narrator, so they won't appear in that list.

### Using Sonia (or another natural voice) through Microsoft Azure

Azure's free tier includes 0.5 million characters of natural speech a month, which is far more than reading messages uses. If you ever reach the limit it just stops; it doesn't charge you.

1. Go to **portal.azure.com** and sign in with a Microsoft account (create a free Azure account if asked).
2. Choose **Create a resource**, search for **Speech**, and pick **Speech** (Azure AI services). Press **Create**.
3. Fill in:
   - **Resource group:** *Create new*, name it `carhub`.
   - **Region:** `UK South`.
   - **Name:** anything unique, e.g. `carhub-speech-yourname`.
   - **Pricing tier:** **Free F0**.
   Press **Review + create**, then **Create**.
4. When it's ready, choose **Go to resource → Keys and Endpoint**. Copy **KEY 1** and the **Location/Region** (e.g. `uksouth`).
5. Add them to `config.json` (mind the commas):
   ```
   {
     "password": "…",
     "port": 3210,
     "azureSpeechKey": "PASTE KEY 1 HERE",
     "azureSpeechRegion": "uksouth"
   }
   ```
   The voice defaults to Sonia. To use another, add e.g. `"azureVoice": "en-GB-RyanNeural"`.
6. Restart the bridge. `bridge.log` says **"Read-aloud uses the Azure voice en-GB-SoniaNeural"**.

Message text is sent to Microsoft to be turned into speech. If Azure can't be reached, the bridge uses the Windows voice instead.

## Updating the bridge

When Claude sends a bridge update, run these in an **administrator PowerShell** window:
```
cd C:\CarHubBridge
powershell -ExecutionPolicy Bypass -File .\restart-bridge.ps1 -Stop
Invoke-WebRequest https://raw.githubusercontent.com/alfadaz/Tesla-hub/main/bridge/server.js -OutFile server.js
Invoke-WebRequest https://raw.githubusercontent.com/alfadaz/Tesla-hub/main/bridge/tesla.js -OutFile tesla.js
Invoke-WebRequest https://raw.githubusercontent.com/alfadaz/Tesla-hub/main/bridge/radionow.js -OutFile radionow.js
Invoke-WebRequest https://raw.githubusercontent.com/alfadaz/Tesla-hub/main/bridge/package.json -OutFile package.json
npm.cmd install
powershell -ExecutionPolicy Bypass -File .\restart-bridge.ps1
```
Your WhatsApp link, password and settings are kept.

### Parental Controls (newer Tesla proxy)

The Car panel's **All controls → Security and modes → Parental Controls** buttons need a newer Tesla command proxy than v0.4.1. To update it (needs Go, as when you first built it):
```
cd $env:TEMP
Invoke-WebRequest https://github.com/teslamotors/vehicle-command/archive/refs/heads/main.zip -OutFile vc.zip -UseBasicParsing
Expand-Archive vc.zip -DestinationPath vc -Force
cd vc\vehicle-command-main
powershell -ExecutionPolicy Bypass -File C:\CarHubBridge\restart-bridge.ps1 -Stop
go build -o C:\CarHubBridge\tesla\tesla-http-proxy.exe .\cmd\tesla-http-proxy
powershell -ExecutionPolicy Bypass -File C:\CarHubBridge\restart-bridge.ps1
```
Everything else in All controls works with the proxy you already have.

## Tesla (Car panel)

The Car panel shows battery, range, charging, temperatures and locks, and lets you control climate, seat heaters, charging and locks, find nearby Superchargers, and send WhatsApp locations and addresses to the car's sat nav. Everything goes through the bridge on your PC, which keeps the Tesla sign-in.

Your bridge address is used throughout: **`media-pc.tail51b559.ts.net`**.

### 1. Create a Tesla developer app

1. Go to **developer.tesla.com** and sign in with your Tesla account. Your Tesla account needs **multi-factor authentication** turned on (Tesla app → Profile → Security).
2. Create an application (**Request app access** / **Create application**) and fill in:
   - **Application name:** something unique, e.g. `Car Hub Darren`.
   - **Description / purpose:** e.g. *Personal dashboard for my own car*.
   - **OAuth grant type:** *Authorization Code and Machine-to-Machine*.
   - **Allowed origin URL:** `https://media-pc.tail51b559.ts.net`
   - **Allowed redirect URI:** `https://media-pc.tail51b559.ts.net/tesla/callback`
   - **Scopes:** Profile Information, Vehicle Information, Vehicle Location, Vehicle Commands, Vehicle Charging Management.
   - If it asks for **billing details**, add them: Tesla charges per request but gives a monthly discount that covers personal use of one car.
3. When the app is created, copy its **Client ID** and **Client Secret**.

### 2. Update the bridge and add the Tesla details

In an **administrator PowerShell** window:
```
cd C:\CarHubBridge
powershell -ExecutionPolicy Bypass -File .\restart-bridge.ps1 -Stop
Invoke-WebRequest https://raw.githubusercontent.com/alfadaz/Tesla-hub/main/bridge/server.js -OutFile server.js
Invoke-WebRequest https://raw.githubusercontent.com/alfadaz/Tesla-hub/main/bridge/tesla.js -OutFile tesla.js
Invoke-WebRequest https://raw.githubusercontent.com/alfadaz/Tesla-hub/main/bridge/radionow.js -OutFile radionow.js
Invoke-WebRequest https://raw.githubusercontent.com/alfadaz/Tesla-hub/main/bridge/package.json -OutFile package.json
npm.cmd install
```
Then add three lines to `config.json` (mind the commas):
```
  "teslaClientId": "PASTE CLIENT ID",
  "teslaClientSecret": "PASTE CLIENT SECRET",
  "teslaDomain": "media-pc.tail51b559.ts.net"
```

### 3. Install Tesla's command signer (needed for controls)

Tesla only accepts controls that are signed with your app's key. Tesla's free tool does that, and the bridge runs it for you.

1. Install **Go** from **go.dev/dl** (the Windows installer, default options).
2. Open a **new** administrator PowerShell window and run these one at a time (this downloads Tesla's code and builds the tool into the bridge folder):
   ```
   cd $env:TEMP
   Invoke-WebRequest https://github.com/teslamotors/vehicle-command/archive/refs/tags/v0.4.1.zip -OutFile vc.zip
   Expand-Archive vc.zip -DestinationPath vc -Force
   cd vc\vehicle-command-0.4.1
   go build -o C:\CarHubBridge\tesla\tesla-http-proxy.exe .\cmd\tesla-http-proxy
   ```
   The last step takes a minute or two. `Test-Path C:\CarHubBridge\tesla\tesla-http-proxy.exe` should then say **True**.
   (The shorter `go install …@latest` doesn't work for this tool, because of how Tesla's code is set up.)

### 4. Start the bridge and check

```
powershell -ExecutionPolicy Bypass -File .\restart-bridge.ps1
```
`bridge.log` should say **"Tesla: set up for media-pc.tail51b559.ts.net"**. On your phone (Wi-Fi off), open
`https://media-pc.tail51b559.ts.net/.well-known/appspecific/com.tesla.3p.public-key.pem` — it should show a short block starting **-----BEGIN PUBLIC KEY-----**. Tesla checks this to confirm the app is yours.

### 5. Connect your Tesla

In the hub, open the **🚗 Car** panel and tap **Connect Tesla**. Sign in to Tesla and approve the permissions. You'll come back to the hub with **"Tesla connected"**, and `bridge.log` will say **"Tesla: app registered"**.

### 6. Add the hub's key to your car (for controls)

On your phone with the Tesla app, open **`https://tesla.com/_ak/media-pc.tail51b559.ts.net`**, near the car, and approve. The car may ask you to tap your key card on the centre console to confirm. You can remove the key any time from the car's **Locks** screen.

Status, Superchargers and Navigate work as soon as you've connected; climate, charging and lock controls need the key.

**Good to know**
- The hub only reads the car when you open the Car panel or press ↻ (Tesla limits how often apps may read a car each day, and reading costs a little of the monthly allowance). If the car is asleep, it shows the last known values; controls wake it automatically.
- Heated seats and the steering wheel heater need climate on, so the hub turns climate on first if needed.
- Unlock needs a second tap to confirm.
- To disconnect, remove the key from the car's Locks screen and revoke the app in your Tesla account's third-party apps.

## Sat nav (Maps panel)

The **🗺 Maps** panel is a turn-by-turn sat nav. It uses free OpenStreetMap services, so there's no key or account to set up:

- **Map:** OpenStreetMap's own map tiles (☀️ Day / 🌙 Night map).
- **Search:** UK postcodes through postcodes.io; places and addresses through Photon and Nominatim.
- **Routes and spoken directions:** Valhalla (OpenStreetMap Germany's public server), with OSRM as a backup.
- **Your position:** the browser's GPS. If the browser doesn't share its location, the hub uses the car's location through the bridge instead, every 15 seconds while you're navigating. Each of those uses a little of your Tesla API allowance (about 240 updates an hour).
- **Voice:** directions are read by the same voice as WhatsApp (Sonia). Music is lowered or paused while it speaks; turn that off under **Lower music for directions**.

The first time you open it, the car's browser may ask to use your location — allow it.

**🛰 Satellite view:** tap 🛰 on the map. It uses Esri's satellite photos with road names over the top, and needs no key.

### Live traffic (optional, free)

Live traffic comes from TomTom. Their free plan gives 50,000 map tiles and 2,500 other requests a day, needs no card, and simply stops (rather than charging) if you ever went over.

1. Go to **developer.tomtom.com** and press **Register**. Sign up with your email and confirm it.
2. Open the **Dashboard**. Under **API Keys** there's a key ready to use (or press **Create key** and tick all the APIs).
3. Copy the key, open the hub's **🗺 Maps** panel (with no destination set), and paste it under **🚦 Live traffic**, then press **Save**.

With the key: the map shows traffic in green, orange and red (tap 🚦 to hide it); routes avoid jams; arrival times include traffic; and while you drive it re-checks every 4 minutes and switches to a faster route if one saves 3 minutes or more.

## Looking after it

All of these go in an **administrator PowerShell** window, after typing `cd C:\CarHubBridge`.

| To… | Type |
|---|---|
| Restart the bridge | `powershell -ExecutionPolicy Bypass -File .\restart-bridge.ps1` |
| Stop it (it starts again with Windows) | `powershell -ExecutionPolicy Bypass -File .\restart-bridge.ps1 -Stop` |
| Remove it completely | `powershell -ExecutionPolicy Bypass -File .\restart-bridge.ps1 -Uninstall`, then `tailscale funnel reset` |
| See what it's doing | open `C:\CarHubBridge\bridge.log` in Notepad |

## If something goes wrong

**The hub says "Can't reach the PC"**
- Check the PC is on and awake, and that Tailscale says it's connected.
- In an administrator PowerShell window, run `tailscale funnel status`. It should list port 3210. If it doesn't, run `tailscale funnel --bg 3210` again.
- Open http://localhost:3210 on the PC. If it doesn't load, run the restart command above.

**The hub says WhatsApp "needs linking"**
WhatsApp unlinks devices if your phone has been offline for about two weeks, or if you remove the PC under Linked devices. To link it again:
1. Run `restart-bridge.ps1 -Stop`.
2. Run `npm start` and scan the QR code.
3. Press Ctrl + C once it says "ready".
4. Run `restart-bridge.ps1`.

**It stopped working after a WhatsApp update**
WhatsApp sometimes changes things that the tool depends on. Update the tool:
1. Run `restart-bridge.ps1 -Stop`.
2. Run `npm update`.
3. Run `restart-bridge.ps1`.

If that doesn't fix it, ask Claude and include the last part of `bridge.log`.

**You want a new password**
1. Run `restart-bridge.ps1 -Stop`.
2. Delete `config.json`.
3. Run `restart-bridge.ps1`.

A new password then appears near the end of `bridge.log`. Enter it in the hub under Edit.
