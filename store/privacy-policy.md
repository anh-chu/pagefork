# Pagefork privacy policy

Last updated: 9 December 2026

Pagefork is a free, open-source Chrome extension. It has no server, no account and no analytics.

**What it handles.** When you connect Pagefork to a bridge program that you run yourself, the extension sends that bridge what your AI agent asks for: the list of open tabs (address and title), page HTML, screenshots, and the results of scripts it runs on the page. It applies the edits the bridge sends back.

**Where it goes.** Only to the bridge address you enter in Pagefork's settings, which by default is your own computer (`ws://localhost:8787`). The developer of Pagefork receives nothing. Pagefork makes no other network requests.

**What it stores.** Your saved edits, change sets, their overviews, and the bridge address and token, in your browser's extension storage on your device. A per-tab count for the toolbar badge, and the component detection results for open tabs, are kept until you close the browser. The side panel works locally and sends nothing. Delete any set from the popup or settings page; removing the extension deletes everything.

**Sharing.** Pagefork does not sell, rent or share data with anyone. Exported set files are created only when you click Export, and go only where you send them.

**Your agent.** The AI agent you connect to the bridge is a separate product with its own privacy policy. What it does with the page content it receives is governed by that product.

**Contact.** Open an issue on the project's GitHub repository.
