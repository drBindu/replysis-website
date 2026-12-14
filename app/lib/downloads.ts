// Where each app is downloaded from. Shared by the home page and /start.
//
// Signed with Azure Trusted Signing, so no SmartScreen warning. Bump this URL's version alongside every new
// signed release: it stays pinned rather than tracking "latest" so an unsigned build can never start
// showing the warning without anyone deciding that.
export const WINDOWS_DIRECT_DOWNLOAD = "https://github.com/drBindu/replysis-windows/releases/download/v1.0.59/Replysis-win-Setup.exe";
// Every Windows button downloads the signed installer (owner, 2026-12-14: no SmartScreen warning on it, and the Store
// lagged weeks behind each release). The Store listing stays up for people who installed from it, but is not linked.
export const WINDOWS_DOWNLOAD = WINDOWS_DIRECT_DOWNLOAD;
export const MAC_DOWNLOAD = "https://github.com/drBindu/replysis-mac/releases/latest/download/InterviewCopilot-mac.dmg";
