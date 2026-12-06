# CoinBook

Crypto portfolio tracker for your phone, with alerts that arrive on Telegram even when the app is closed.

## Setup (about 10 minutes)

1. **GitHub**: this folder is your repo. Private is fine.
2. **Netlify**: Add new site, Import an existing project, GitHub, pick this repo, Deploy. No build settings needed.
3. **Telegram**: in Telegram message @BotFather, send /newbot, copy the token. Open your new bot and press Start. Message @userinfobot to get your chat ID.
4. **Netlify, Site configuration, Environment variables**, add:
   - `SYNC_KEY`: a long secret you invent (12+ characters, no spaces)
   - `TELEGRAM_BOT_TOKEN`: from BotFather
   - `TELEGRAM_CHAT_ID`: from userinfobot
   Then Deploys, Trigger deploy, so the server picks them up.
5. Open your Netlify link on your phone and install it (Share, Add to Home Screen on iPhone; menu, Install app on Android).
6. In the app: Settings, Server alerts, type the same `SYNC_KEY`, tap Connect, then Send test message.

From then on, every rule you set in the app is copied to the server automatically.

## How it works

- `public/` is the app. Your coins stay in your phone's browser.
- `netlify/functions/sync.mjs` saves your alert rules (symbol, buy price, targets; never quantities) and reports status.
- `netlify/functions/check-prices.mjs` runs every 5 minutes, gets prices (Binance, then OKX if Binance blocks the server), and sends Telegram messages.
- Each rule alerts once, then re-arms if the price backs off 2%.

## Limits

- Netlify's free plan has 300 credits a month and stops your sites if they run out. This setup uses a small fraction. Check Usage in Netlify after a day.
- Checks run every 5 minutes, so an alert can arrive up to about 5 minutes after the price crosses your level.
- Never put Binance API keys anywhere in this project.
