// Shared live-browser runtime: Camoufox on a private Xvfb display, a human
// take-over/hand-back lease, view-only and lease video, RFB desktop, host
// authorization, Cortex browser-session registration, and page audio.
export { launchCamoufox, camoufoxBrowser, clearStaleLocks, FIREFOX_PREFS, PROFILE_LOCK_FILES, slotProxy } from './camoufox-browser.mjs';
export { guardPlaywrightNullResponse, isPlaywrightNullResponse } from './playwright-guard.mjs';
export { createBrowserDisplay, openBrowserVideo, BROWSER_VIDEO_MIME, BROWSER_VIDEO_SIZE } from './browser-video.mjs';
export { createBrowserDesktop } from './browser-desktop.mjs';
export { openBrowserRFB } from './browser-rfb.mjs';
export { BrowserControl } from './browser-control.mjs';
export { BrowserHandoff, BrowserPausedError } from './browser-handoff.mjs';
export { BrowserDesktopInput } from './browser-desktop-input.mjs';
export { BrowserHumanView } from './browser-human-view.mjs';
export { browserIntervention, detectBrowserIntervention, BROWSER_HANDOFF_REASONS } from './browser-intervention.mjs';
export { browserAuthorizer, profileAuthorizer, PROFILE_COMMANDS } from './browser-authorizer.mjs';
export { browserVideoRPC } from './browser-video-rpc.mjs';
export { browserHandlers, addBrowserControlService, loadBrowserControlService, grpc, protoLoader } from './browser-grpc.mjs';
export { BrowserSessionAPI, hostInvocation, voiceSession } from './browser-session.mjs';
export { BrowserAudio } from './browser-audio.mjs';
export { audioCommands, createAudioRoute, openAudio, SAMPLE_RATE } from './audio.mjs';
export { CortexConversation } from './bridge.mjs';
export { gatewaySocketURL, openSpeech, RealtimeTranscription, speakRealtime, speechURL, transcriptionURL } from './speech-gateway.mjs';
export { isAddressed, attributeSpeaker } from './attention.mjs';
export { ReplyInbox } from './reply-inbox.mjs';
export { TranscriptQueue } from './transcript-queue.mjs';
export { SpeechPlayback, handleSpeak } from './speech-playback.mjs';
export { timedVoiceStage } from './voice-latency.mjs';
export { realtimeFailureStage, realtimeProviderFailureStage, voiceFailureMessage } from './voice-failure.mjs';
export { BrowserProfileBusyError, PersistentBrowserProfile, PROFILE_ROOT, PROFILE_WAIT_MS, siteOf } from './browser-profile.mjs';
export { activeSpeakerSourceFor } from './active-speaker.mjs';
export { MeetActiveSpeakerSource, MEET_SELECTORS, readMeetSpeakers } from './meet-active-speaker.mjs';
export { PolledSpeakerSource, SAMPLE_INTERVAL_MS, cleanSpeakers } from './speaker-sampler.mjs';
