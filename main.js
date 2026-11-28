const { app, BrowserWindow, session, Menu, dialog, net } = require('electron');
const path = require('path');
const fs = require('fs');
const fsPromises = require('fs').promises;
const captchaSolver = require('./captcha_solver.js');

// ------------------------------------------------------------------
// CONFIGURATION DES SWITCHES DE LIGNE DE COMMANDE
// ------------------------------------------------------------------
app.commandLine.appendSwitch('force-webrtc-ip-handling-policy', 'disable_non_proxied_udp');
app.commandLine.appendSwitch('webrtc-ip-handling-policy', 'disable_non_proxied_udp');
app.commandLine.appendSwitch('disable-webrtc-hw-decoding');
app.commandLine.appendSwitch('disable-webrtc-hw-encoding');
app.commandLine.appendSwitch('enforce-webrtc-ip-permission-check');
app.commandLine.appendSwitch('dns-prefetch-disable');
app.commandLine.appendSwitch('disable-features', 'DevToolsDisablePasteProtection');

// ------------------------------------------------------------------
// CONFIGURATION RENDER WEBSOCKET, COMPOSITE & DRAPEAUX D'IGNORANCE
// ------------------------------------------------------------------
const RENDER_WS_URL = 'wss://only-faucet.onrender.com';
const COMPOSITE_OPTIONS = {
    useRenderServer: true,
    processingTarget: 'mobile',
    duplicateScene: false,
    gridSceneScale: 2,
    claimDelayMs: 0
};

const IGNORE_PAGE_RELOAD = true;
const IGNORE_PAUSE = true;
const IGNORE_RECAPTCHA = true;
const IGNORE_SECONDARY_WINDOW_CLOSE = true;
const IGNORE_VIDEO_LOCK = true;
const IGNORE_YOUTUBE_DETECTION = true;
const IGNORE_LOAD_DELAY = true;
const IGNORE_LOOP_DELAY = true;
const IGNORE_CONCURRENCY_LOCKS = true;
const IGNORE_ACTIVE_SLOT_WAIT = true;

const PRELOAD_PATH = path.join(__dirname, 'preload.js');
const CAPTCHA_DETECTOR_V2_PATH = path.join(__dirname, 'captcha_detector_v2.js');
const CAPTCHA_DETECTOR_V1_PATH = path.join(__dirname, 'captcha_detector.js');
const PROXY_PATH = path.join(__dirname, 'proxy.txt');
const COOKIES_PATH = path.join(__dirname, 'cookie.json');
const CONFIG_YT_PATH = path.join(__dirname, 'window-youtube.json');
const CONFIG_MAIN_PATH = path.join(__dirname, 'window-main.json');
const AUDIO_PATH = path.join(__dirname, 'captcha.mp3');
const DELAY_PATH = path.join(__dirname, 'time.txt');

const DEFAULT_GEMINI_PROMPT = `We are going to play a game. I will provide you with an image, and you must analyze it.

IMAGE STRUCTURE:

- Top left: A box containing the REFERENCE IMAGE.
- Top right: A box containing the TEXT (instructions).
- Middle: The ORIGINAL SCENE to analyze, containing exactly 8 monsters. You must select 2 monsters according to the instructions in the top-right box and the reference image in the top-left box.
- Bottom: An identical copy of the original scene from the middle, overlaid with a grid of red lines.

The bottom grid contains exactly 23 columns and 14 rows. Each cell contains a small blue label in the format ColumnLetterRowNumber, for example A1, B1, or W14.

Use these blue labels directly to locate the center of each selected monster in the original scene. Do not calculate a virtual grid or guess the coordinates. The original scene and the gridded copy have exactly the same dimensions and alignment.

The columns are labeled from A to W (A = 1, W = 23), and the rows are numbered from 1 to 14 (1 at the top, 14 at the bottom).

Therefore, you must identify exactly 2 monsters.

STRICT RESPONSE FORMAT (no additional text, no Markdown, no explanations):
ColumnLetter;RowNumber
ColumnLetter;RowNumber

Example of a valid response:
C;5
W;14`;

let renderSocket = null;
let renderSocketReadyPromise = null;
let renderPingTimer = null;
let pendingRenderJob = null;
let renderJobInFlight = false;
let challengeCaptureInProgress = false;
let lastCapturedChallengeKey = null;
let automationLoopTimer = null;

// ------------------------------------------------------------------
// SYSTÈME DE LOG AMÉLIORÉ + DÉTECTION INACTIVITÉ
// ------------------------------------------------------------------
let lastLogTimestamp = Date.now();
const INACTIVITY_TIMEOUT_SECONDS = 120;
let inactivityWatcherInterval = null;
let freezeReloadInProgress = false;
let freezeReloadTimeout = null;
let isInSensitiveState = false;

function log(type, message) {
    if (
        typeof message === "string" &&
        (message.includes("Rechargement de page") || message.includes("Validée ! Total:"))
    ) {
        return;
    }

    lastLogTimestamp = Date.now();

    const now = new Date();
    const time = now.toLocaleTimeString("fr-FR", {
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit"
    });

    const colors = {
        reset: "\x1b[0m",
        dim: "\x1b[2m",
        bright: "\x1b[1m",
        timeColor: "\x1b[38;2;242;143;12m",
        green: "\x1b[38;2;22;250;76m",
        cyan: "\x1b[38;2;22;231;250m",
        violet: "\x1b[38;2;198;53;242m",
        orange: "\x1b[38;2;250;208;72m",
        taskMessage: "\x1b[38;2;177;242;12m",
        reloadMessage: "\x1b[38;2;8;14;130m",
        pageLoadedMessage: "\x1b[38;2;161;8;67m",
        red: "\x1b[38;2;255;80;80m",
        blue: "\x1b[38;2;80;140;255m",
        white: "\x1b[97m",
        gray: "\x1b[90m",
        magenta: "\x1b[95m"
    };

    const colorMap = {
        info: colors.cyan,
        success: colors.green,
        task: colors.green + colors.bright,
        warning: colors.orange,
        error: colors.red,
        captcha: colors.red + colors.bright,
        debug: colors.magenta,
        config: colors.white,
        proxy: colors.blue,
        cookie: colors.violet,
        youtube: colors.violet + colors.bright
    };

    const logType = (type || "info").toLowerCase();
    let labelColor = colorMap[logType] || colors.cyan;
    let messageColor = (logType === "task") ? colors.taskMessage : labelColor;

    if (logType === "info") {
        if (message.includes("Pas de tâche →")) messageColor = colors.reloadMessage;
        else if (message.includes("Rechargement de page")) messageColor = colors.pageLoadedMessage;
    }

    const timePart = `${colors.timeColor}${time}${colors.reset}`;
    const typePart = `${labelColor}[ ]${colors.reset}`;
    const messagePart = `${messageColor}${message}${colors.reset}`;

    console.log(`${timePart} ${typePart} ${messagePart}`);
}

function forceReloadMainWindow(reason = 'serveur') {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    log("warning", `🔄 Rechargement demandé (${reason}) → reload de la fenêtre principale...`);
    closeAllSecondaryWindows();
    resetAllBlockingFlags();
    automationRunning = false;
    taskClickInProgress = false;
    taskProcessInProgress = false;
    mcPromptDetectedAt = null;
    lastCapturedChallengeKey = null;
    lastOnlyFaucetStateKey = null;
    lastLogTimestamp = Date.now();
    mainWindow.reload();
}

function safeReloadMainWindow() {
    if (IGNORE_PAGE_RELOAD) return;
    if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.reload();
    }
}

function resetAllBlockingFlags() {
    taskJustClicked = false;
    handleVideoWatchedEnoughCalled = false;
    rewardClaimedWhileWatching = false;
    isResolvingCaptcha = false;
    delayAfterSuspiciousWindowClose = false;
    isNewYoutubeWindowOpen = false;
    challengeCaptureInProgress = false;
    automationPaused = false;
    isReCaptchaMode = false;
    captchaDetected = false;
    waitingForVideoUnlock = null;
}

function checkInactivityAndRestart() {
    if (freezeReloadInProgress) return;
    if (isInSensitiveState || isFullScreenFromTitle || taskJustClicked || challengeCaptureInProgress || renderJobInFlight) {
        lastLogTimestamp = Date.now();
        return;
    }

    const now = Date.now();
    const secondsSinceLastLog = Math.floor((now - lastLogTimestamp) / 1000);

    if (secondsSinceLastLog >= INACTIVITY_TIMEOUT_SECONDS) {
        if (IGNORE_PAGE_RELOAD) {
            lastLogTimestamp = Date.now();
            return;
        }
        freezeReloadInProgress = true;
        log("warning", `AUCUN LOG depuis ${secondsSinceLastLog}s → gel détecté → RECHARGEMENT`);
        closeAllSecondaryWindows();
        resetAllBlockingFlags();
        automationRunning = false;
        taskClickInProgress = false;
        if (freezeReloadTimeout) clearTimeout(freezeReloadTimeout);
        freezeReloadTimeout = setTimeout(() => {
            if (!freezeReloadInProgress) return;
            freezeReloadInProgress = false;
            freezeReloadTimeout = null;
            if (mainWindow && !mainWindow.isDestroyed()) {
                mainWindow.webContents.reloadIgnoringCache();
            }
        }, 30000);
        setTimeout(() => {
            if (mainWindow && !mainWindow.isDestroyed()) {
                lastLogTimestamp = Date.now();
                mainWindow.reload();
            } else {
                freezeReloadInProgress = false;
            }
        }, 1800);
    }
}

function startInactivityWatcher() {
    if (inactivityWatcherInterval) return;
    inactivityWatcherInterval = setInterval(() => {
        checkInactivityAndRestart();
    }, 15000);
}

// ==========================================================================
// WEBSOCKET RENDER + COMPOSITE
// ==========================================================================
function closeRenderSocket() {
    if (renderPingTimer) {
        clearInterval(renderPingTimer);
        renderPingTimer = null;
    }
    renderSocketReadyPromise = null;
    renderSocket = null;
    renderJobInFlight = false;
    if (pendingRenderJob) {
        clearTimeout(pendingRenderJob.timer);
        const reject = pendingRenderJob.reject;
        pendingRenderJob = null;
        reject(new Error('Connexion WebSocket Render fermée.'));
    }
}

function getRenderWebSocket() {
    if (renderSocket && renderSocket.readyState === WebSocket.OPEN) {
        return Promise.resolve(renderSocket);
    }
    if (renderSocketReadyPromise) return renderSocketReadyPromise;

    renderSocketReadyPromise = new Promise((resolve, reject) => {
        let settled = false;
        const ws = new WebSocket(RENDER_WS_URL);
        renderSocket = ws;

        const fail = (err) => {
            if (!settled) {
                settled = true;
                closeRenderSocket();
                reject(err instanceof Error ? err : new Error(String(err)));
            }
        };

        ws.onopen = () => {
            try {
                ws.send(JSON.stringify({ type: 'register_extension' }));
                renderPingTimer = setInterval(() => {
                    if (ws.readyState === WebSocket.OPEN) {
                        ws.send(JSON.stringify({ type: 'ping' }));
                    }
                }, 20000);
                settled = true;
                log("success", `🌐 Connecté au serveur Render (${RENDER_WS_URL})`);
                resolve(ws);
            } catch (err) {
                fail(err);
            }
        };

        ws.onerror = () => {
            fail(new Error(`Connexion WebSocket impossible vers ${RENDER_WS_URL}`));
        };

        ws.onclose = () => {
            closeRenderSocket();
            if (!settled) fail(new Error('Connexion WebSocket fermée par Render.'));
        };

        ws.onmessage = (event) => {
            let data;
            try {
                data = JSON.parse(typeof event.data === 'string' ? event.data : event.data.toString());
            } catch {
                return;
            }

            if (data.type === 'pong' || data.type === 'registered') return;

            if (
                data.type === 'reload_page' ||
                data.type === 'reload' ||
                data.type === 'force_reload' ||
                data.action === 'reload_page' ||
                data.action === 'reload' ||
                data.reload === true
            ) {
                renderJobInFlight = false;
                if (pendingRenderJob) {
                    clearTimeout(pendingRenderJob.timer);
                    pendingRenderJob = null;
                }
                forceReloadMainWindow(data.type || data.action || 'WebSocket Render');
                return;
            }

            if (!pendingRenderJob) return;

            if (data.type === 'job_accepted') {
                pendingRenderJob.jobId = data.id;
                log("captcha", `📤 Tâche acceptée par Render (id: ${data.id}) → traitement par ${COMPOSITE_OPTIONS.processingTarget}...`);
                return;
            }

            if (data.type === 'job_result' && (!pendingRenderJob.jobId || data.id === pendingRenderJob.jobId)) {
                clearTimeout(pendingRenderJob.timer);
                const resolveJob = pendingRenderJob.resolve;
                pendingRenderJob = null;
                renderJobInFlight = false;
                resolveJob(data.response || '');
                return;
            }

            if (data.type === 'job_expired') {
                clearTimeout(pendingRenderJob.timer);
                const rejectJob = pendingRenderJob.reject;
                pendingRenderJob = null;
                renderJobInFlight = false;
                rejectJob(new Error(data.error || 'La tâche a expiré après 2 minutes.'));
                return;
            }

            if (data.type === 'job_cancelled') {
                clearTimeout(pendingRenderJob.timer);
                const rejectJob = pendingRenderJob.reject;
                pendingRenderJob = null;
                renderJobInFlight = false;
                rejectJob(new Error('La tâche Render a été supprimée.'));
                return;
            }

            if (data.type === 'error') {
                clearTimeout(pendingRenderJob.timer);
                const rejectJob = pendingRenderJob.reject;
                pendingRenderJob = null;
                renderJobInFlight = false;
                rejectJob(new Error(data.error || 'Erreur du serveur Render.'));
            }
        };
    });

    return renderSocketReadyPromise;
}

async function sendImageToRenderAndWait(imageDataUrl, timeoutMs = 300000) {
    if (!IGNORE_CONCURRENCY_LOCKS && (renderJobInFlight || pendingRenderJob)) {
        throw new Error('Une analyse Render est déjà en cours.');
    }
    renderJobInFlight = true;

    try {
        const ws = await getRenderWebSocket();
        return await new Promise((resolve, reject) => {
            pendingRenderJob = {
                jobId: null,
                resolve: (val) => {
                    renderJobInFlight = false;
                    resolve(val);
                },
                reject: (err) => {
                    renderJobInFlight = false;
                    reject(err);
                },
                timer: setTimeout(() => {
                    pendingRenderJob = null;
                    renderJobInFlight = false;
                    reject(new Error('Délai dépassé (timeout Render).'));
                }, timeoutMs)
            };

            try {
                ws.send(JSON.stringify({
                    type: 'analyze_image',
                    prompt: DEFAULT_GEMINI_PROMPT,
                    imageDataUrl,
                    tabId: 1,
                    processingTarget: COMPOSITE_OPTIONS.processingTarget
                }));
            } catch (err) {
                clearTimeout(pendingRenderJob.timer);
                pendingRenderJob = null;
                renderJobInFlight = false;
                reject(err);
            }
        });
    } catch (err) {
        renderJobInFlight = false;
        throw err;
    }
}

function columnLetterToIndex(colStr) {
    let idx = 0;
    for (let i = 0; i < colStr.length; i++) {
        idx = idx * 26 + (colStr.charCodeAt(i) - 'A'.charCodeAt(0) + 1);
    }
    return idx - 1;
}

function parseGridCoordinates(rawText, imgWidth, imgHeight, cols = 23, rows = 14) {
    const coords = [];
    const colWidth = imgWidth / cols;
    const rowHeight = imgHeight / rows;

    if (!rawText) return coords;

    const lines = rawText.split('\n');
    for (let line of lines) {
        line = line.trim().toUpperCase().replace(/\s+/g, '');
        if (!line || !line.includes(';')) continue;

        const parts = line.split(';');
        if (parts.length !== 2) continue;

        const [colStr, rowStr] = parts;
        if (/^[A-Z]{1,2}$/.test(colStr)) {
            const colIdx = columnLetterToIndex(colStr);
            if (/^\d+$/.test(rowStr)) {
                const rowIdx = parseInt(rowStr, 10) - 1;
                if (colIdx >= 0 && colIdx < cols && rowIdx >= 0 && rowIdx < rows) {
                    const x = Math.round((colIdx + 0.5) * colWidth);
                    const y = Math.round((rowIdx + 0.5) * rowHeight);
                    coords.push({ x, y, cell: `${colStr};${rowStr}` });
                }
            }
        }
    }
    return coords;
}

function gaussianRandom(mean, std) {
    let u = 0, v = 0;
    while (u === 0) u = Math.random();
    while (v === 0) v = Math.random();
    return mean + std * Math.sqrt(-2.0 * Math.log(u)) * Math.cos(2.0 * Math.PI * v);
}

function bezierPoint(t, p0, p1, p2, p3) {
    const u = 1 - t;
    return u*u*u*p0 + 3*u*u*t*p1 + 3*u*t*t*p2 + t*t*t*p3;
}

async function moveMouseNaturally(window, fromX, fromY, toX, toY) {
    if (!window || window.isDestroyed()) return;
    const ctrl1x = fromX + (toX - fromX) * 0.3 + gaussianRandom(0, 40);
    const ctrl1y = fromY + (toY - fromY) * 0.3 + gaussianRandom(0, 40);
    const ctrl2x = fromX + (toX - fromX) * 0.7 + gaussianRandom(0, 40);
    const ctrl2y = fromY + (toY - fromY) * 0.7 + gaussianRandom(0, 40);
    const steps = Math.max(6, Math.floor(Math.abs(toX - fromX) + Math.abs(toY - fromY)) / 30);
    for (let i = 1; i <= steps; i++) {
        const t = i / steps;
        const x = Math.round(bezierPoint(t, fromX, ctrl1x, ctrl2x, toX));
        const y = Math.round(bezierPoint(t, fromY, ctrl1y, ctrl2y, toY));
        window.webContents.sendInputEvent({ type: 'mouseMove', x, y });
        await new Promise(r => setTimeout(r, Math.max(4, Math.round(gaussianRandom(14, 6)))));
    }
}

let lastMouseX = 640;
let lastMouseY = 360;

async function sendNativeMouseClick(window, clientX, clientY) {
    if (!window || window.isDestroyed()) return false;
    const zoomFactor = window.webContents.getZoomFactor() || 1;
    const nativeX = Math.round(clientX * zoomFactor);
    const nativeY = Math.round(clientY * zoomFactor);

    await moveMouseNaturally(window, lastMouseX, lastMouseY, nativeX, nativeY);
    await new Promise(r => setTimeout(r, Math.max(20, Math.round(gaussianRandom(60, 25)))));
    window.webContents.sendInputEvent({ type: 'mouseDown', x: nativeX, y: nativeY, button: 'left', clickCount: 1 });
    await new Promise(r => setTimeout(r, Math.max(20, Math.round(gaussianRandom(55, 15)))));
    window.webContents.sendInputEvent({ type: 'mouseUp', x: nativeX, y: nativeY, button: 'left', clickCount: 1 });

    lastMouseX = nativeX;
    lastMouseY = nativeY;
    return true;
}

async function clickVerifyUntilResolved(window, maxAttempts = 8) {
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        if (!window || window.isDestroyed()) return;

        await applyOnlyFaucetCaptchaMove(window);
        const state = await detectOnlyFaucetPageState(window);
        if (!state.hasMcCard && !state.hasMcBox) {
            log("success", "✅ Challenge terminé");
            return;
        }

        const verifyRes = await clickElementLikeMouse(window, 'verify');
        if (!verifyRes.clicked) {
            log("warning", "⚠️ Bouton Verify introuvable");
            return;
        }

        log("task", `🖱️ Bouton Verify cliqué (${attempt}/${maxAttempts}) à (${verifyRes.x}, ${verifyRes.y})`);
        await new Promise(r => setTimeout(r, 1000));

        const afterState = await detectOnlyFaucetPageState(window);
        if (!afterState.hasMcCard) {
            log("success", "✅ Challenge validé après Verify !");
            return;
        }
    }
    log("info", "Verify réessayé 8 fois, attente de la suite...");
}

async function captureBuildCompositeAndSendToRender(window) {
    if (!window || window.isDestroyed()) return;
    if (!IGNORE_CONCURRENCY_LOCKS && (challengeCaptureInProgress || renderJobInFlight)) return;
    challengeCaptureInProgress = true;

    try {
        const challengeData = await window.webContents.executeJavaScript(`
            (function() {
                const card = document.querySelector('.mc-card');
                if (!card) return { ready: false, reason: 'no-card' };

                const expired = card.querySelector('.mc-expired');
                if (expired && !expired.hasAttribute('hidden')) {
                    return { ready: false, reason: 'expired' };
                }

                const ref = card.querySelector('.mc-ref');
                const stage = card.querySelector('.mc-stage');
                const prompt = document.querySelector('div.mc-prompt');
                const title = prompt?.querySelector('b')?.innerText?.trim() || null;
                const subtitle = prompt?.querySelector('span')?.innerText?.trim() || null;

                if (!ref || !stage || !title) {
                    return { ready: false, reason: 'incomplete' };
                }

                let refRect = ref.getBoundingClientRect();
                let stageRect = stage.getBoundingClientRect();
                if (refRect.width <= 0 || refRect.height <= 0 || stageRect.width <= 0 || stageRect.height <= 0) {
                    return { ready: false, reason: 'zero-size' };
                }

                const needScroll =
                    refRect.top < 0 || refRect.bottom > window.innerHeight ||
                    stageRect.top < 0 || stageRect.bottom > window.innerHeight;

                if (needScroll) {
                    stage.scrollIntoView({ block: 'center', behavior: 'instant' });
                    refRect = ref.getBoundingClientRect();
                    stageRect = stage.getBoundingClientRect();
                }

                return {
                    ready: true,
                    needScroll,
                    title,
                    subtitle,
                    dpr: window.devicePixelRatio || 1,
                    ref: { x: refRect.x, y: refRect.y, width: refRect.width, height: refRect.height },
                    stage: { x: stageRect.x, y: stageRect.y, width: stageRect.width, height: stageRect.height }
                };
            })()
        `);

        if (!challengeData || !challengeData.ready) {
            return;
        }

        const challengeSignature = `${challengeData.title}|${challengeData.subtitle}|${Math.round(challengeData.stage.x)}x${Math.round(challengeData.stage.y)}`;
        if (challengeSignature === lastCapturedChallengeKey) {
            return;
        }
        lastCapturedChallengeKey = challengeSignature;

        if (challengeData.needScroll) {
            await new Promise(r => setTimeout(r, 250));
        }

        const nativeImage = await window.webContents.capturePage();
        const screenshotDataUrl = nativeImage.toDataURL();

        const compositeResult = await window.webContents.executeJavaScript(`
            (async function() {
                const screenshotDataUrl = ${JSON.stringify(screenshotDataUrl)};
                const ref = ${JSON.stringify(challengeData.ref)};
                const stage = ${JSON.stringify(challengeData.stage)};
                const title = ${JSON.stringify(challengeData.title)};
                const subtitle = ${JSON.stringify(challengeData.subtitle)};
                const dpr = ${Number(challengeData.dpr) || 1};
                const duplicateScene = ${Boolean(COMPOSITE_OPTIONS.duplicateScene)};
                const gridScale = Math.min(${Number(COMPOSITE_OPTIONS.gridSceneScale) || 2}, 2);

                const img = new Image();
                await new Promise((resolve, reject) => {
                    img.onload = resolve;
                    img.onerror = () => reject(new Error('Impossible de charger la capture'));
                    img.src = screenshotDataUrl;
                });

                const scaleX = img.naturalWidth / window.innerWidth;
                const scaleY = img.naturalHeight / window.innerHeight;

                const refWidth = Math.round(ref.width * dpr);
                const refHeight = Math.round(ref.height * dpr);
                const stageWidth = Math.round(stage.width * dpr);
                const stageHeight = Math.round(stage.height * dpr);

                const gridWidth = Math.round(stageWidth * gridScale);
                const gridHeight = Math.round(stageHeight * gridScale);
                const compositeWidth = gridWidth;
                const refDrawWidth = Math.min(Math.round(refWidth * gridScale), compositeWidth);
                const refDrawHeight = Math.round(refHeight * (refDrawWidth / refWidth));
                const headerHeight = Math.max(refDrawHeight, 120);
                const compositeHeight = headerHeight + gridHeight * (duplicateScene ? 2 : 1);

                const canvas = document.createElement('canvas');
                canvas.width = compositeWidth;
                canvas.height = compositeHeight;
                const ctx = canvas.getContext('2d');

                ctx.fillStyle = '#000000';
                ctx.fillRect(0, 0, compositeWidth, compositeHeight);

                const textX = refDrawWidth;
                const textBoxWidth = compositeWidth - refDrawWidth;
                const padding = 14;
                const maxWidth = Math.max(80, textBoxWidth - padding * 2);
                let y = 28;

                ctx.textAlign = 'left';
                ctx.textBaseline = 'alphabetic';
                ctx.fillStyle = '#ffffff';
                ctx.font = '700 18px Arial, sans-serif';

                const drawLines = (text, lineHeight) => {
                    const words = String(text || '').replace(/\\s+/g, ' ').trim().split(' ');
                    let line = '';
                    for (const word of words) {
                        const candidate = line ? line + ' ' + word : word;
                        if (ctx.measureText(candidate).width > maxWidth && line) {
                            ctx.fillText(line, textX + padding, y);
                            y += lineHeight;
                            line = word;
                        } else {
                            line = candidate;
                        }
                    }
                    if (line) {
                        ctx.fillText(line, textX + padding, y);
                        y += lineHeight;
                    }
                };

                drawLines(title || '(aucun titre)', 23);
                if (subtitle) {
                    y += 6;
                    ctx.fillStyle = '#d1d5db';
                    ctx.font = '400 14px Arial, sans-serif';
                    drawLines(subtitle, 19);
                }

                ctx.filter = 'grayscale(100%)';
                ctx.drawImage(
                    img,
                    Math.round(ref.x * scaleX), Math.round(ref.y * scaleY),
                    Math.round(ref.width * scaleX), Math.round(ref.height * scaleY),
                    0, 0, refDrawWidth, refDrawHeight
                );
                ctx.drawImage(
                    img,
                    Math.round(stage.x * scaleX), Math.round(stage.y * scaleY),
                    Math.round(stage.width * scaleX), Math.round(stage.height * scaleY),
                    0, headerHeight, gridWidth, gridHeight
                );
                ctx.filter = 'none';

                return {
                    dataUrl: canvas.toDataURL('image/png'),
                    compositeWidth,
                    compositeHeight,
                    gridWidth,
                    gridHeight
                };
            })()
        `);

        log("captcha", `📸 Composite 200% prête (${compositeResult.compositeWidth}x${compositeResult.compositeHeight}) | "${challengeData.title}" → envoi Render (mobile)...`);

        const rawAnswer = (await sendImageToRenderAndWait(compositeResult.dataUrl)).trim();
        const cleanedAnswer = rawAnswer.replace(/```[a-z]*\n?/gi, '').replace(/```/g, '').trim();

        log("success", `📩 Réponse Render reçue : ${cleanedAnswer.replace(/\n/g, ' | ')}`);

        const coords = parseGridCoordinates(
            cleanedAnswer,
            compositeResult.gridWidth,
            compositeResult.gridHeight,
            23,
            14
        );

        if (coords.length === 0) {
            throw new Error(`Aucune coordonnée valide dans la réponse Render : ${cleanedAnswer.slice(0, 60)}`);
        }

        const dpr = Number(challengeData.dpr) || 1;
        const gridScale = Math.min(Number(COMPOSITE_OPTIONS.gridSceneScale) || 2, 2);
        let delay = 300;
        for (let i = 0; i < coords.length; i++) {
            const c = coords[i];
            const clickX = challengeData.stage.x + ((c.x / gridScale) / dpr);
            const clickY = challengeData.stage.y + ((c.y / gridScale) / dpr);
            await new Promise(r => setTimeout(r, Math.max(150, Math.round(gaussianRandom(delay, delay * 0.3)))));
            await sendNativeMouseClick(window, clickX, clickY);
            log("task", `🎯 Clic monstre ${i + 1}/${coords.length} [${c.cell}] à (${Math.round(clickX)}, ${Math.round(clickY)})`);
            delay = 500;
        }

        await new Promise(r => setTimeout(r, 500));
        await clickVerifyUntilResolved(window, 8);
    } catch (err) {
        log("error", `❌ Erreur capture/Render : ${err.message}`);
    } finally {
        challengeCaptureInProgress = false;
    }
}

// ==========================================================================
// MENU CONTEXTUEL
// ==========================================================================
function showContextMenu(window, params) {
    const menuTemplate = [];

    menuTemplate.push({
        label: '🔍 Inspecter',
        accelerator: 'Ctrl+Shift+I',
        click: () => {
            try {
                window.webContents.inspectElement(params.x, params.y);
                if (window.webContents.isDevToolsOpened()) {
                    window.webContents.devToolsWebContents.focus();
                }
                log("debug", `🔍 Inspecter → (${params.x}, ${params.y})`);
            } catch (err) {
                log("error", `Erreur inspecter: ${err.message}`);
            }
        }
    });

    menuTemplate.push({ type: 'separator' });

    if (params.linkURL) {
        menuTemplate.push({
            label: '🔗 Ouvrir le lien dans un nouvel onglet',
            click: () => {
                const newWindow = new BrowserWindow({
                    width: 1280,
                    height: 720,
                    webPreferences: {
                        nodeIntegration: false,
                        contextIsolation: true,
                        preload: PRELOAD_PATH,
                        additionalArguments: buildGeoAdditionalArgs()
                    }
                });
                attachContextMenu(newWindow);
                newWindow.loadURL(params.linkURL);
            }
        });

        menuTemplate.push({
            label: '🔗 Copier l\'adresse du lien',
            click: () => {
                const { clipboard } = require('electron');
                clipboard.writeText(params.linkURL);
            }
        });

        menuTemplate.push({ type: 'separator' });
    }

    if (params.mediaType === 'image' && params.srcURL) {
        menuTemplate.push({
            label: '🖼️ Ouvrir l\'image dans un nouvel onglet',
            click: () => {
                const newWindow = new BrowserWindow({
                    width: 1000,
                    height: 800,
                    webPreferences: {
                        nodeIntegration: false,
                        contextIsolation: true,
                        preload: PRELOAD_PATH,
                        additionalArguments: buildGeoAdditionalArgs()
                    }
                });
                attachContextMenu(newWindow);
                newWindow.loadURL(params.srcURL);
            }
        });

        menuTemplate.push({
            label: '🖼️ Copier l\'adresse de l\'image',
            click: () => {
                const { clipboard } = require('electron');
                clipboard.writeText(params.srcURL);
            }
        });

        menuTemplate.push({ type: 'separator' });
    }

    if (params.selectionText && params.selectionText.trim()) {
        menuTemplate.push({
            label: '📋 Copier',
            accelerator: 'Ctrl+C',
            click: () => {
                const { clipboard } = require('electron');
                clipboard.writeText(params.selectionText);
            }
        });

        menuTemplate.push({
            label: '🔍 Rechercher dans Google',
            click: () => {
                const url = `https://www.google.com/search?q=${encodeURIComponent(params.selectionText)}`;
                const newWindow = new BrowserWindow({
                    width: 1200,
                    height: 800,
                    webPreferences: {
                        nodeIntegration: false,
                        contextIsolation: true,
                        preload: PRELOAD_PATH,
                        additionalArguments: buildGeoAdditionalArgs()
                    }
                });
                attachContextMenu(newWindow);
                newWindow.loadURL(url);
            }
        });

        menuTemplate.push({ type: 'separator' });
    }

    if (params.isEditable) {
        menuTemplate.push({ label: '✂️ Couper', accelerator: 'Ctrl+X', role: 'cut' });
        menuTemplate.push({ label: '📋 Copier', accelerator: 'Ctrl+C', role: 'copy' });
        menuTemplate.push({ label: '📋 Coller', accelerator: 'Ctrl+V', role: 'paste' });
        menuTemplate.push({ label: '🔤 Tout sélectionner', accelerator: 'Ctrl+A', role: 'selectAll' });
        menuTemplate.push({ type: 'separator' });
    }

    menuTemplate.push({
        label: '🔄 Actualiser',
        accelerator: 'Ctrl+R',
        click: () => {
            if (window === mainWindow && IGNORE_PAGE_RELOAD) return;
            window.webContents.reload();
        }
    });

    menuTemplate.push({
        label: '⬅️ Retour',
        click: () => {
            if (window.webContents.canGoBack()) window.webContents.goBack();
        }
    });

    menuTemplate.push({
        label: '➡️ Avancer',
        click: () => {
            if (window.webContents.canGoForward()) window.webContents.goForward();
        }
    });

    menuTemplate.push({ type: 'separator' });

    menuTemplate.push({
        label: '💾 Sauvegarder la page',
        click: () => window.webContents.downloadURL(window.webContents.getURL())
    });

    menuTemplate.push({
        label: '🖨️ Imprimer',
        click: () => window.webContents.print({})
    });

    menuTemplate.push({ type: 'separator' });

    menuTemplate.push({
        label: window.webContents.isDevToolsOpened() ? '❌ Fermer les DevTools' : '🔧 Ouvrir les DevTools',
        accelerator: 'Ctrl+Shift+I',
        click: () => {
            if (window.webContents.isDevToolsOpened()) {
                window.webContents.closeDevTools();
            } else {
                window.webContents.openDevTools({ mode: 'detach' });
            }
        }
    });

    try {
        const menu = Menu.buildFromTemplate(menuTemplate);
        menu.popup({ window });
    } catch (err) {
        log("error", `Erreur affichage menu: ${err.message}`);
    }
}

function attachContextMenu(window) {
    if (!window || window.isDestroyed()) return;
    if (window.__contextMenuAttached) return;
    window.__contextMenuAttached = true;

    window.webContents.on('context-menu', (event, params) => {
        showContextMenu(window, params);
    });
}

// ------------------------------------------------------------------
// DOSSIERS LOCKS & WAIT
// ------------------------------------------------------------------
const LOCKS_DIR = path.join(__dirname, '..', '..', 'locks');
const WAIT_DIR = path.join(__dirname, '..', '..', 'wait');

if (!fs.existsSync(LOCKS_DIR)) {
    try { fs.mkdirSync(LOCKS_DIR, { recursive: true }); } catch {}
}
if (!fs.existsSync(WAIT_DIR)) {
    try { fs.mkdirSync(WAIT_DIR, { recursive: true }); } catch {}
}

function getVideoLockPath(videoId) {
    if (!videoId) return null;
    return path.join(LOCKS_DIR, `ytlock-${videoId}.lock`);
}

function acquireVideoLock(videoId) {
    if (IGNORE_VIDEO_LOCK || !videoId) return true;
    const lockPath = getVideoLockPath(videoId);
    try {
        fs.openSync(lockPath, 'wx');
        return true;
    } catch (err) {
        if (err.code === 'EEXIST') {
            log("youtube", `Vidéo ${videoId} déjà verrouillée → SKIP`);
            return false;
        }
        return false;
    }
}

function releaseVideoLock(videoId) {
    if (IGNORE_VIDEO_LOCK || !videoId) return;
    const lockPath = getVideoLockPath(videoId);
    try {
        if (fs.existsSync(lockPath)) {
            fs.unlinkSync(lockPath);
            log("youtube", `Verrou LIBÉRÉ pour vidéo ${videoId}`);
        }
    } catch {}
}

// ------------------------------------------------------------------
// LIMITATION NOMBRE D'INSTANCES ACTIVES + FILE D'ATTENTE
// ------------------------------------------------------------------
const NOMBRE_FILE = path.join(LOCKS_DIR, 'nombre.txt');
const ACTIVE_PREFIX = 'active-';
const WAITING_PREFIX = 'waiting-';

let myActiveLockFile = null;
let myWaitingFile = null;
let hasActivePermission = false;

async function readMaxActiveCount() {
    try {
        const content = await fsPromises.readFile(NOMBRE_FILE, 'utf8');
        const num = parseInt(content.trim(), 10);
        if (isNaN(num) || num < 1) return 999;
        return num;
    } catch {
        return 999;
    }
}

async function countActiveInstances() {
    try {
        const files = await fsPromises.readdir(LOCKS_DIR);
        return files.filter(f => f.startsWith(ACTIVE_PREFIX) && f.endsWith('.lock')).length;
    } catch {
        return 0;
    }
}

async function getSortedWaitingFiles() {
    try {
        const files = await fsPromises.readdir(WAIT_DIR);
        return files
            .filter(f => f.startsWith(WAITING_PREFIX) && f.endsWith('.lock'))
            .map(f => {
                const match = f.match(/waiting-(\d+)-([a-z0-9]+)\.lock/);
                const timestamp = match && match[1] ? parseInt(match[1], 10) : Infinity;
                return { filename: f, timestamp };
            })
            .filter(item => Number.isFinite(item.timestamp))
            .sort((a, b) => a.timestamp - b.timestamp);
    } catch {
        return [];
    }
}

async function tryTakeActiveSlot() {
    if (hasActivePermission && myActiveLockFile) {
        try {
            await fsPromises.access(path.join(LOCKS_DIR, myActiveLockFile));
            return true;
        } catch {
            hasActivePermission = false;
            myActiveLockFile = null;
        }
    }
    const maxAllowed = await readMaxActiveCount();
    const currentActive = await countActiveInstances();
    if (currentActive < maxAllowed) {
        const waitingList = await getSortedWaitingFiles();
        const isFirstInLine = waitingList.length === 0 || (myWaitingFile && waitingList[0].filename === myWaitingFile);
        if (isFirstInLine) {
            for (let attempt = 0; attempt < 3; attempt++) {
                const rand = Math.random().toString(36).substring(2, 9);
                const filename = `${ACTIVE_PREFIX}${rand}.lock`;
                const fullPath = path.join(LOCKS_DIR, filename);
                try {
                    await fsPromises.writeFile(fullPath, String(process.pid), { flag: 'wx' });
                    const oldWaitingFile = myWaitingFile;
                    myActiveLockFile = filename;
                    hasActivePermission = true;
                    log("success", `→ Slot ACTIF obtenu : ${filename} (${currentActive + 1}/${maxAllowed})${oldWaitingFile ? ` (Supprimer :${oldWaitingFile})` : ''}`);
                    if (myWaitingFile) {
                        try { await fsPromises.unlink(path.join(WAIT_DIR, myWaitingFile)); } catch {}
                        myWaitingFile = null;
                    }
                    return true;
                } catch (err) {
                    if (err.code !== 'EEXIST') break;
                }
            }
        }
    }
    if (!myWaitingFile) {
        const timestampMs = Date.now();
        const rand = Math.random().toString(36).substring(2, 8);
        const filename = `${WAITING_PREFIX}${timestampMs}-${rand}.lock`;
        const fullPath = path.join(WAIT_DIR, filename);
        try {
            await fsPromises.writeFile(fullPath, String(process.pid), { flag: 'wx' });
            myWaitingFile = filename;
            log("info", `→ Inscrit en attente : ${filename}`);
        } catch {}
    }
    return false;
}

function releaseActiveSlot() {
    if (!myActiveLockFile) return;
    const pathToDelete = path.join(LOCKS_DIR, myActiveLockFile);
    try {
        if (fs.existsSync(pathToDelete)) fs.unlinkSync(pathToDelete);
    } catch {}
    myActiveLockFile = null;
    hasActivePermission = false;
}

try {
    const lockFiles = fs.readdirSync(LOCKS_DIR).filter(f => f.endsWith('.lock'));
    for (const file of lockFiles) {
        const filePath = path.join(LOCKS_DIR, file);
        const ageMin = (Date.now() - fs.statSync(filePath).mtimeMs) / 1000 / 60;
        if (ageMin > 45) fs.unlinkSync(filePath);
    }
    const waitFiles = fs.readdirSync(WAIT_DIR).filter(f => f.endsWith('.lock'));
    for (const file of waitFiles) {
        const filePath = path.join(WAIT_DIR, file);
        const ageMin = (Date.now() - fs.statSync(filePath).mtimeMs) / 1000 / 60;
        if (ageMin > 45) fs.unlinkSync(filePath);
    }
} catch {}

// ------------------------------------------------------------------
// UTILITAIRES
// ------------------------------------------------------------------
function getRandomDelay(min, max) {
    return Math.floor(Math.random() * (max - min + 1) + min);
}

function extractVideoId(url) {
    if (!url) return null;
    try {
        const u = new URL(url);
        if (u.hostname.includes('aviso.bz') && u.searchParams.has('go_url')) {
            return extractVideoId(u.searchParams.get('go_url'));
        }
        if (u.hostname.includes('youtube.com')) return u.searchParams.get('v');
        if (u.hostname === 'youtu.be') return u.pathname.replace(/^\/+/, '').split(/[?#]/)[0];
        if (u.hostname.includes('youtube.com') && u.pathname.includes('/embed/')) {
            const match = u.pathname.match(/\/embed\/([^/?]+)/);
            if (match && match[1]) return match[1];
        }
        if (u.hostname.includes('youtube.com') && u.pathname.includes('/v/')) {
            const match = u.pathname.match(/\/v\/([^/?]+)/);
            if (match && match[1]) return match[1];
        }
        if (u.hostname.includes('google.com') && u.searchParams.has('url')) {
            return extractVideoId(u.searchParams.get('url'));
        }
    } catch {}

    const regexPatterns = [
        /(?:v=|v\/|vi=|vi\/|youtu\.be\/|embed\/|user\/[^\/]+\/)([a-zA-Z0-9_-]{11})/,
        /([a-zA-Z0-9_-]{11})(?:\?|&|$)/
    ];
    for (const pattern of regexPatterns) {
        const match = url.match(pattern);
        if (match && match[1] && match[1].length === 11) return match[1];
    }
    return null;
}

function cleanYoutubeUrl(url) {
    if (!url) return null;
    try {
        if (url.includes('aviso.bz/go/') && url.includes('go_url=')) {
            const goUrl = new URL(url).searchParams.get('go_url');
            if (goUrl && (goUrl.includes('youtube.com') || goUrl.includes('youtu.be'))) return goUrl;
        }
        if (url.includes('google.com/url') && url.includes('url=')) {
            const goUrl = new URL(url).searchParams.get('url');
            if (goUrl && (goUrl.includes('youtube.com') || goUrl.includes('youtu.be'))) return goUrl;
        }
        if (url.includes('youtube.com') || url.includes('youtu.be')) return url;
    } catch {}
    return url;
}

// ------------------------------------------------------------------
// MISE À L'ÉCHELLE AUTOMATIQUE DU CONTENU DES FENÊTRES
// ------------------------------------------------------------------
let youtubeZoomUpdateTimeout = null;
let mainZoomUpdateTimeout = null;

function updateWindowZoom(window, referenceWidth, referenceHeight, label) {
    if (!window || window.isDestroyed() || !window.webContents) return;
    try {
        const [contentWidth, contentHeight] = window.getContentSize();
        if (!contentWidth || !contentHeight) return;
        const zoomFactor = Math.max(0.35, Math.min(1, contentWidth / referenceWidth, contentHeight / referenceHeight));
        window.webContents.setZoomFactor(zoomFactor);
        log("debug", `Zoom ${label} automatique : ${Math.round(zoomFactor * 100)} % (${contentWidth}x${contentHeight})`);
    } catch {}
}

function updateYoutubeZoom(window) {
    updateWindowZoom(window, 1280, 720, "YouTube");
}

function updateMainWindowZoom(window) {
    updateWindowZoom(window, 1200, 800, "principal");
}

function scheduleYoutubeZoomUpdate(window) {
    if (youtubeZoomUpdateTimeout) clearTimeout(youtubeZoomUpdateTimeout);
    youtubeZoomUpdateTimeout = setTimeout(() => {
        youtubeZoomUpdateTimeout = null;
        updateYoutubeZoom(window);
    }, 100);
}

function scheduleMainWindowZoomUpdate(window) {
    if (mainZoomUpdateTimeout) clearTimeout(mainZoomUpdateTimeout);
    mainZoomUpdateTimeout = setTimeout(() => {
        mainZoomUpdateTimeout = null;
        updateMainWindowZoom(window);
    }, 100);
}

// ------------------------------------------------------------------
// CAPTURE YOUTUBE EN RÉSOLUTION NORMALE (CTRL+D)
// ------------------------------------------------------------------
let youtubeCaptureInProgress = false;

async function captureYoutubeAtFullResolution() {
    if (youtubeCaptureInProgress || !youtubeDirectWindow || youtubeDirectWindow.isDestroyed()) return;
    youtubeCaptureInProgress = true;
    try {
        const captureContents = youtubeDirectWindow.webContents;
        const nativeWidth = 1920;
        const nativeHeight = 1080;
        const originalZoom = captureContents.getZoomFactor() || 1;
        const timestamp = new Date().toISOString().replace(/[:.]/g, '-').replace('T', '_').replace('Z', '');
        const outputPath = path.join(__dirname, `capture-youtube-${timestamp}.png`);
        const debuggerInstance = captureContents.debugger;
        let debuggerAttached = false;
        let metricsOverridden = false;

        try {
            debuggerInstance.attach('1.3');
            debuggerAttached = true;
            await debuggerInstance.sendCommand('Page.enable');
            captureContents.setZoomFactor(1);
            await debuggerInstance.sendCommand('Emulation.setDeviceMetricsOverride', {
                width: nativeWidth,
                height: nativeHeight,
                deviceScaleFactor: 1,
                mobile: false,
                scale: 1
            });
            metricsOverridden = true;
            const layoutMetrics = await debuggerInstance.sendCommand('Page.getLayoutMetrics');
            const contentSize = layoutMetrics.cssContentSize || layoutMetrics.contentSize;
            const pageWidth = Math.max(nativeWidth, Math.ceil(contentSize.width));
            const pageHeight = Math.max(nativeHeight, Math.ceil(contentSize.height));
            const screenshot = await debuggerInstance.sendCommand('Page.captureScreenshot', {
                format: 'png',
                fromSurface: true,
                captureBeyondViewport: true,
                clip: { x: 0, y: 0, width: pageWidth, height: pageHeight, scale: 1 }
            });
            await fsPromises.writeFile(outputPath, Buffer.from(screenshot.data, 'base64'));
            log("success", `Capture native enregistrée : ${outputPath} (${pageWidth}x${pageHeight})`);
        } finally {
            if (metricsOverridden) {
                try { await debuggerInstance.sendCommand('Emulation.clearDeviceMetricsOverride'); } catch {}
            }
            try { captureContents.setZoomFactor(originalZoom); } catch {}
            if (debuggerAttached) {
                try { debuggerInstance.detach(); } catch {}
            }
        }
    } catch (err) {
        log("error", `Échec de la capture YouTube : ${err.message}`);
    } finally {
        youtubeCaptureInProgress = false;
    }
}

// ------------------------------------------------------------------
// VARIABLES GLOBALES
// ------------------------------------------------------------------
let mainWindow;
let youtubeWindow;
let youtubeDirectWindow;
let successCount = 0;
let automationPaused = false;
let captchaDetected = false;
let captchaDetectionInterval = null;
let savedYouTubeConfig = null;
let savedMainConfig = null;
let currentProxy = null;
let youtubeWindowCreated = false;
let lastTaskClickTime = 0;
let checkSecondaryWindowsTimeout = null;
let delayAfterSuspiciousWindowClose = false;
let aProxies = [];
let bProxies = [];
let currentProxyIndex = 0;
let consecutiveEmptyReloads = 0;
let currentTaskTargetUrl = null;
let lastLoggedUrl = null;
let waitingForVideoUnlock = null;
let waitingUnlockInterval = null;
let waitingStartTime = 0;
let currentTaskRequiredTime = 0;
let youtubeVideoMonitorInterval = null;
let youtubeVideoStartTime = 0;
let youtubeVideoFullyWatched = false;
let isNewYoutubeWindowOpen = false;
let taskJustClicked = false;
let handleVideoWatchedEnoughCalled = false;
let waitDelayAfterWatch = 10;
let youtubeForceCloseTimeout = null;
let isResolvingCaptcha = false;
let rewardClaimedWhileWatching = false;
let automationRunning = false;
let taskClickInProgress = false;
let isReCaptchaMode = false;
let taskProcessInProgress = false;
let lastOnlyFaucetStateKey = null;
let lastClaimClickTime = 0;
let mcPromptDetectedAt = null;

let proxyGeoProfile = null;

// ------------------------------------------------------------------
// PROFIL AUTOMATIQUE
// ------------------------------------------------------------------
const currentFolderName = path.basename(__dirname);
let instanceName = currentFolderName;
if (!instanceName || instanceName === 'ELECTRON' || instanceName === 'aviso-automation') {
    instanceName = 'default-profile';
}
const baseUserData = app.getPath('userData');
const customUserData = path.join(baseUserData, `aviso-${instanceName}`);
app.setPath('userData', customUserData);
log("info", `Dossier userData utilisé : ${customUserData}`);

// ------------------------------------------------------------------
// Modes visibilité + mode 5 (YouTube seul)
// ------------------------------------------------------------------
const modeArg = process.argv[2] || '1';
const mode = parseInt(modeArg, 10);
let mainShow = true;
let youtubeShow = true;
let onlyYoutubeMode = false;
if (mode === 1) { mainShow = true; youtubeShow = true; }
else if (mode === 2) { mainShow = false; youtubeShow = false; }
else if (mode === 3) { mainShow = false; youtubeShow = true; }
else if (mode === 4) { mainShow = true; youtubeShow = false; }
else if (mode === 5) {
    onlyYoutubeMode = true;
    mainShow = false;
    youtubeShow = true;
}

const TARGET_URL = 'https://onlyfaucet.com/faucet/currency/usdt';

// ------------------------------------------------------------------
// PLACEMENT PERSISTANT & INSTANTANÉ
// ------------------------------------------------------------------
const ONLYFAUCET_CAPTCHA_MOVE_ENABLED = true;
const ONLYFAUCET_PRELOAD_MOVE_PATH = path.join(customUserData, 'onlyfaucet-captcha-preload.js');

function buildOnlyFaucetCaptchaMoveInline() {
    return `(function() {
  try {
    const STYLE_ID = 'onlyfaucet-captcha-only-style';
    const CAPTCHA_CONTAINER_ID = 'onlyfaucet-captcha-below-theme';
    const CAPTCHA_SEL = 'div[id^="w_"][class*="mc_"], div[class*="mc_"]:has(.mc-gate)';

    const cssText = \`
      \${CAPTCHA_SEL}:not(#\${CAPTCHA_CONTAINER_ID} > *) {
        opacity: 0 !important;
        visibility: hidden !important;
      }
      #\${CAPTCHA_CONTAINER_ID} {
        width: min(100% - 24px, 430px) !important;
        margin: 76px auto 16px !important;
        position: relative !important;
        z-index: 20 !important;
        opacity: 1 !important;
        visibility: visible !important;
      }
      #\${CAPTCHA_CONTAINER_ID} > *,
      #\${CAPTCHA_CONTAINER_ID} * {
        opacity: 1 !important;
        visibility: visible !important;
      }
      #\${CAPTCHA_CONTAINER_ID} > * {
        margin: 0 auto !important;
      }
      .onlyfaucet-toast-bottom-left.swal2-container,
      .onlyfaucet-toast-bottom-left {
        position: fixed !important;
        top: auto !important;
        left: 12px !important;
        right: auto !important;
        bottom: 12px !important;
        inset: auto auto 12px 12px !important;
        transform: none !important;
        display: block !important;
        width: 230px !important;
        max-width: calc(100vw - 24px) !important;
        height: auto !important;
        min-height: 0 !important;
        padding: 0 !important;
        overflow: visible !important;
        grid-template-areas: none !important;
        grid-template-columns: none !important;
        grid-template-rows: none !important;
        z-index: 99999 !important;
      }
      .onlyfaucet-resize-reward-notice {
        position: relative !important;
        top: auto !important;
        left: auto !important;
        right: auto !important;
        bottom: auto !important;
        transform: none !important;
        width: 230px !important;
        max-width: calc(100vw - 24px) !important;
        margin: 0 !important;
        padding: 6px 8px !important;
        font-size: 10px !important;
        line-height: 1.2 !important;
      }
      .onlyfaucet-resize-reward-notice .swal2-title,
      .onlyfaucet-resize-reward-notice .swal2-html-container {
        margin: 2px 6px !important;
        font-size: 10px !important;
        line-height: 1.2 !important;
      }
      .onlyfaucet-resize-reward-notice .swal2-icon {
        width: 1.3em !important;
        height: 1.3em !important;
        margin: 3px 5px !important;
      }
      .onlyfaucet-resize-reward-notice .swal2-close {
        width: 1.1em !important;
        height: 1.1em !important;
        font-size: 1.2em !important;
      }
    \`;

    function ensureStyle() {
      let style = document.getElementById(STYLE_ID);
      if (!style) {
        style = document.createElement('style');
        style.id = STYLE_ID;
        style.textContent = cssText;
      }
      const targetParent = document.head || document.documentElement;
      if (targetParent && style.parentNode !== targetParent) {
        targetParent.appendChild(style);
      }
    }

    function isInsideAd(el) {
      if (!el || !(el instanceof Element)) return false;
      return Boolean(
        el.closest(
          'iframe, ins, .ads, .banner-container, .banner30, .left-ads, .right-ads, ' +
          '[class*="cc-"], [class*="ad-"], [id*="ad_"], [id*="ads"]'
        )
      );
    }

    function resizeToastNotification() {
      const toastMessage = /has been sent to your FaucetPay account|Verification failed\.\s*Please try again\./i;
      const knownNoticeSelector = '[role="alert"], [role="status"], .swal2-popup, .swal2-toast, .toast, [class*="toast"], [class*="notification"], .alert, .notyf__toast, .toastify';
      const body = document.body;
      if (!body) return;

      document.querySelectorAll('.swal2-container').forEach((container) => {
        if (isInsideAd(container)) return;
        if (container.querySelector('.swal2-popup, .swal2-toast')) {
          container.classList.add('onlyfaucet-toast-bottom-left');
          container.querySelectorAll('.swal2-popup, .swal2-toast').forEach((popup) => {
            if (!isInsideAd(popup)) popup.classList.add('onlyfaucet-resize-reward-notice');
          });
        }
      });

      for (const element of body.querySelectorAll('*')) {
        if (element.closest('#onlyfaucet-captcha-below-theme')) continue;
        if (isInsideAd(element)) continue;
        const text = (element.innerText || element.textContent || '').replace(/\s+/g, ' ').trim();
        if (!text || text.length > 400 || !toastMessage.test(text)) continue;

        let target = element.closest(knownNoticeSelector);
        if (!target) {
          let current = element;
          for (let depth = 0; depth < 7 && current.parentElement && current.parentElement !== body; depth += 1) {
            current = current.parentElement;
            if (current.id === 'onlyfaucet-captcha-below-theme' || isInsideAd(current)) {
              target = null;
              break;
            }
            const classes = typeof current.className === 'string' ? current.className : '';
            const role = current.getAttribute('role') || '';
            const position = window.getComputedStyle(current).position;
            if (
              /toast|notification|alert|swal|notyf|toastify/i.test(classes) ||
              role === 'alert' ||
              role === 'status' ||
              ((position === 'fixed' || position === 'absolute') && text.length < 400)
            ) {
              target = current;
              break;
            }
          }
        }
        if (!target) target = element;

        if (target && !isInsideAd(target) && target !== body && target !== document.documentElement) {
          target.classList.add('onlyfaucet-resize-reward-notice');
          const toastContainer = target.closest('.swal2-container, [class*="toast-container"], [class*="notification-container"]');
          if (toastContainer && !isInsideAd(toastContainer)) {
            toastContainer.classList.add('onlyfaucet-toast-bottom-left');
          }
        }
      }
    }

    function moveCaptchaBelowTheme() {
      if (!location.hostname || !location.hostname.includes('onlyfaucet.com')) return;
      ensureStyle();
      resizeToastNotification();

      const candidates = Array.from(document.querySelectorAll('div[id^="w_"][class*="mc_"], div[class*="mc_"]'))
        .filter((el) => el.querySelector('.mc-gate, .mc-card, .mc-box, .mc-prompt') || el.className.includes('mc_'));

      const captcha = candidates[0] || null;
      if (!captcha) return;

      const form = captcha.closest('form');
      let host = document.getElementById(CAPTCHA_CONTAINER_ID);
      if (!host) {
        host = document.createElement('div');
        host.id = CAPTCHA_CONTAINER_ID;
        const themeToggle = document.querySelector('a[href*="/home/dark"]');
        const header = document.querySelector('.header-container') ||
          (themeToggle ? themeToggle.closest('header, nav, .navbar, .topbar, div') : null);

        if (header && header.parentNode) {
          header.parentNode.insertBefore(host, header.nextSibling);
        } else if (document.body) {
          document.body.insertBefore(host, document.body.firstChild);
        } else {
          return;
        }
      }

      if (captcha.parentNode !== host) {
        host.appendChild(captcha);
        if (form && form.id) {
          captcha.querySelectorAll('input, button').forEach((control) => {
            if (!control.getAttribute('form')) control.setAttribute('form', form.id);
          });
        }
      }
    }

    moveCaptchaBelowTheme();

    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', moveCaptchaBelowTheme, { once: true });
    }
    window.addEventListener('load', moveCaptchaBelowTheme, { once: true });

    if (!window.__onlyfaucetCaptchaObserver) {
      const startObserver = () => {
        const root = document.documentElement || document.body;
        if (!root || window.__onlyfaucetCaptchaObserver) return;
        window.__onlyfaucetCaptchaObserver = new MutationObserver(() => {
          moveCaptchaBelowTheme();
        });
        window.__onlyfaucetCaptchaObserver.observe(root, { childList: true, subtree: true });
      };
      if (document.documentElement) startObserver();
      else document.addEventListener('readystatechange', startObserver, { once: true });
    }

    if (!window.__onlyfaucetCaptchaInterval) {
      window.__onlyfaucetCaptchaInterval = setInterval(moveCaptchaBelowTheme, 120);
    }
  } catch (_) {}
})();`;
}

function ensureOnlyFaucetPreloadRegistered() {
    if (!ONLYFAUCET_CAPTCHA_MOVE_ENABLED) return;
    try {
        fs.mkdirSync(path.dirname(ONLYFAUCET_PRELOAD_MOVE_PATH), { recursive: true });
        const preloadCode = `if (typeof location !== 'undefined' && location.hostname && location.hostname.includes('onlyfaucet.com')) {
${buildOnlyFaucetCaptchaMoveInline()}
}
`;
        fs.writeFileSync(ONLYFAUCET_PRELOAD_MOVE_PATH, preloadCode, 'utf8');

        if (!app.isReady()) return;

        const normalizedTarget = path.resolve(ONLYFAUCET_PRELOAD_MOVE_PATH);
        if (typeof session.defaultSession.registerPreloadScript === 'function' && typeof session.defaultSession.getPreloadScripts === 'function') {
            const existingScripts = session.defaultSession.getPreloadScripts() || [];
            const alreadyRegistered = existingScripts.some((s) => s && s.filePath && path.resolve(s.filePath) === normalizedTarget);
            if (!alreadyRegistered) {
                session.defaultSession.registerPreloadScript({
                    filePath: ONLYFAUCET_PRELOAD_MOVE_PATH,
                    type: 'frame'
                });
            }
        } else {
            const existingPreloads = session.defaultSession.getPreloads() || [];
            const alreadyPresent = existingPreloads.some((p) => path.resolve(p) === normalizedTarget);
            if (!alreadyPresent) {
                session.defaultSession.setPreloads([...existingPreloads, ONLYFAUCET_PRELOAD_MOVE_PATH]);
            }
        }
    } catch (err) {
        log("debug", `Preload OnlyFaucet non installé : ${err.message}`);
    }
}

async function applyOnlyFaucetCaptchaMove(window) {
    if (!ONLYFAUCET_CAPTCHA_MOVE_ENABLED || !window || window.isDestroyed()) return;
    ensureOnlyFaucetPreloadRegistered();
    const currentUrl = window.webContents.getURL() || '';
    if (!currentUrl.includes('onlyfaucet.com')) return;
    try {
        await window.webContents.executeJavaScript(buildOnlyFaucetCaptchaMoveInline(), true);
    } catch {}
}

const YOUTUBE_HOME = 'https://www.youtube.com/';
const MAX_TIME_IN_YOUTUBE = 180000;

function getDiamondForState() {
    if (!IGNORE_RECAPTCHA && automationPaused && isReCaptchaMode) return '🔴';
    if (!IGNORE_PAUSE && automationPaused) return '💛';
    if (!IGNORE_RECAPTCHA && captchaDetected) return '🔴';
    return '🔷';
}

async function showSessionIpDiagnostics() {
    if (!mainWindow || mainWindow.isDestroyed()) return;

    let result;
    try {
        result = await mainWindow.webContents.executeJavaScript(`
            (async function() {
                async function probe(url) {
                    const controller = new AbortController();
                    const timer = setTimeout(() => controller.abort(), 12000);
                    try {
                        const response = await fetch(url, {
                            cache: 'no-store',
                            credentials: 'omit',
                            signal: controller.signal
                        });
                        if (!response.ok) throw new Error('HTTP ' + response.status);
                        return { ip: (await response.text()).trim() };
                    } catch (error) {
                        return { error: String(error && error.message ? error.message : error) };
                    } finally {
                        clearTimeout(timer);
                    }
                }
                return {
                    timestamp: new Date().toISOString(),
                    pageUrl: location.origin,
                    ipv4: await probe('https://api4.ipify.org'),
                    ipv6: await probe('https://api6.ipify.org')
                };
            })()
        `, true);
    } catch (error) {
        result = {
            timestamp: new Date().toISOString(),
            pageUrl: 'indisponible',
            ipv4: { error: String(error && error.message ? error.message : error) },
            ipv6: { error: String(error && error.message ? error.message : error) }
        };
    }

    const display = (value) => value && value.ip ? value.ip : 'Non disponible — ' + ((value && value.error) || 'erreur inconnue');
    const reportPath = path.join(app.getPath('userData'), 'session-ip-diagnostic.json');
    try {
        await fsPromises.mkdir(path.dirname(reportPath), { recursive: true });
        await fsPromises.writeFile(reportPath, JSON.stringify(result, null, 2), 'utf8');
    } catch (error) {
        log('error', `Impossible d'enregistrer le diagnostic IP : ${error.message}`);
    }

    await dialog.showMessageBox(mainWindow, {
        type: 'info',
        title: 'Diagnostic IP — session Electron',
        message: 'Adresses observées depuis cette fenêtre Electron',
        detail: `IPv4 : ${display(result.ipv4)}\nIPv6 : ${display(result.ipv6)}\n\nRapport local : ${reportPath}\nHeure UTC : ${result.timestamp}`,
        buttons: ['OK']
    });
}

function updateMenu() {
    const profileName = instanceName;
    const diamond = getDiamondForState();
    const stateText = ' [ACTIF]';

    const template = [
        { label: `${diamond} ${profileName} ${diamond}${stateText}`, enabled: false },
        { label: `IP principale: ${currentProxy ? currentProxy.ip : 'Direct'}`, enabled: false },
        { label: `IP YouTube: ${bProxies.length > 0 ? bProxies[0].ip : 'Direct'}`, enabled: false },
        { label: `Géo proxy: ${proxyGeoProfile ? `${proxyGeoProfile.countryCode} / ${proxyGeoProfile.timezone}` : 'inconnue'}`, enabled: false },
        { type: 'separator' },
        { label: 'File', submenu: [{ role: 'quit', label: 'Quitter' }] },
        {
            label: 'Fenêtres',
            submenu: [
                { label: 'Sauvegarder position + taille YouTube (Ctrl+S)', accelerator: 'Ctrl+S', click: saveYouTubeWindowConfig },
                { label: 'Sauvegarder position + taille Aviso principal (Ctrl+Shift+S)', accelerator: 'Ctrl+Shift+S', click: saveMainWindowConfig },
                { type: 'separator' },
                {
                    label: 'Supprimer configuration YouTube',
                    click: async () => {
                        try { await fsPromises.unlink(CONFIG_YT_PATH); savedYouTubeConfig = null; } catch {}
                    }
                },
                {
                    label: 'Supprimer configuration Aviso principal',
                    click: async () => {
                        try { await fsPromises.unlink(CONFIG_MAIN_PATH); savedMainConfig = null; } catch {}
                    }
                }
            ]
        },
        {
            label: 'Automation',
            submenu: [
                {
                    label: 'Ouvrir DevTools (Ctrl+I)',
                    accelerator: 'Ctrl+I',
                    click: () => {
                        const focusedWindow = BrowserWindow.getFocusedWindow() || mainWindow;
                        if (focusedWindow && !focusedWindow.isDestroyed()) {
                            if (focusedWindow.webContents.isDevToolsOpened()) focusedWindow.webContents.closeDevTools();
                            else focusedWindow.webContents.openDevTools({ mode: 'detach' });
                        }
                    }
                },
                {
                    label: 'Vérifier IPv4/IPv6 de cette session',
                    click: showSessionIpDiagnostics
                },
                { label: 'Capturer YouTube en 1280x720 (Ctrl+D)', accelerator: 'Ctrl+D', click: captureYoutubeAtFullResolution },
                { label: 'Changer de Proxy (Manuellement)', accelerator: 'Ctrl+P', click: () => rotateProxy(true) },
                { label: 'Afficher + Sauvegarder cookies Aviso (Ctrl+K)', accelerator: 'Ctrl+K', click: logAndSaveAvisoCookies },
                { type: 'separator' },
                {
                    label: 'Pause / Reprendre',
                    accelerator: 'Ctrl+Space',
                    click: () => {
                        automationPaused = false;
                        isReCaptchaMode = false;
                        captchaDetected = false;
                        resetAllBlockingFlags();
                        updateMenu();
                        startAutomation();
                    }
                }
            ]
        }
    ];
    Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

// ------------------------------------------------------------------
// Proxy TrueProxies & Rotation
// ------------------------------------------------------------------
const TRUEPROXIES_DEFAULTS = {
    protocol: 'http',
    host: '',
    port: 8080,
    username: '',
    password: '',
    country: '',
    sessionPrefix: 'onlyfaucet',
    rotateSessionOnRotate: true,
    sessionCounter: 1
};

let trueProxiesEndpoint = null;

function parseTrueProxiesLine(rawLine) {
    let line = String(rawLine || '').trim();
    if (!line || line.startsWith('#') || line.startsWith('//')) return null;

    let type = 'A';
    if (line.toUpperCase().startsWith('B-')) {
        type = 'B';
        line = line.substring(2).trim();
    } else if (line.toUpperCase().startsWith('A-')) {
        line = line.substring(2).trim();
    }

    let protocol = TRUEPROXIES_DEFAULTS.protocol;
    let rest = line;
    const schemeMatch = rest.match(/^(https?|socks5):\/\//i);
    if (schemeMatch) {
        protocol = schemeMatch[1].toLowerCase();
        rest = rest.slice(schemeMatch[0].length);
    }

    const parts = rest.split(':');
    if (parts.length < 4) return null;

    const host = parts[0].trim();
    const port = parseInt(parts[1].trim(), 10);
    const username = parts[2].trim();
    const password = parts.slice(3).join(':').trim();

    if (!host || isNaN(port) || port <= 0 || !username || !password) return null;

    return {
        protocol,
        ip: host,
        port,
        username,
        password,
        baseUsername: username,
        fullLine: rawLine,
        type,
        provider: 'trueproxies'
    };
}

function buildTrueProxiesUsername(proxyObj, sessionSeq = null) {
    let user = proxyObj.baseUsername || proxyObj.username || TRUEPROXIES_DEFAULTS.username || '';
    if (!user) return '';

    const country = String(process.env.TRUEPROXIES_COUNTRY || TRUEPROXIES_DEFAULTS.country || '').trim();
    if (country && !/country-/i.test(user)) {
        user = `${user}-country-${country.toUpperCase()}`;
    }

    if (sessionSeq !== null && sessionSeq !== undefined) {
        const prefix = String(process.env.TRUEPROXIES_SESSION_PREFIX || TRUEPROXIES_DEFAULTS.sessionPrefix || 'sess').trim();
        const sessionTag = `session-${prefix}${sessionSeq}`;
        if (/-session-[^:]+/i.test(user)) {
            user = user.replace(/-session-[^:]+/i, `-${sessionTag}`);
        } else {
            user = `${user}-${sessionTag}`;
        }
    }
    return user;
}

function buildElectronProxyRules(proxyObj) {
    const scheme = proxyObj.protocol === 'socks5' ? 'socks5' : 'http';
    return `${scheme}://${proxyObj.ip}:${proxyObj.port}`;
}

// ------------------------------------------------------------------
// GÉOLOCALISATION DU PROXY — VERSION CORRIGÉE
// ipinfo.io en premier (pas de cache Cloudflare), ip-api.com en fallback
// Auth proxy manuelle (net.request ne passe pas par app.on('login'))
// ------------------------------------------------------------------
const GEO_CACHE_PATH = path.join(customUserData, 'proxy-geo-cache.json');

const LANG_MAP = {
    FR: ['fr-FR', 'fr', 'en-US', 'en'],
    BE: ['fr-BE', 'fr', 'en-US', 'en'],
    CH: ['fr-CH', 'fr', 'de-CH', 'en'],
    CA: ['fr-CA', 'fr', 'en-CA', 'en'],
    US: ['en-US', 'en'],
    GB: ['en-GB', 'en'],
    DE: ['de-DE', 'de', 'en-US', 'en'],
    ES: ['es-ES', 'es', 'en-US', 'en'],
    IT: ['it-IT', 'it', 'en-US', 'en'],
    NL: ['nl-NL', 'nl', 'en-US', 'en'],
    BR: ['pt-BR', 'pt', 'en-US', 'en'],
    PT: ['pt-PT', 'pt', 'en-US', 'en'],
    JP: ['ja-JP', 'ja', 'en-US', 'en'],
    AU: ['en-AU', 'en'],
    NZ: ['en-NZ', 'en'],
    IN: ['en-IN', 'en', 'hi-IN', 'hi'],
    RU: ['ru-RU', 'ru', 'en-US', 'en'],
    PL: ['pl-PL', 'pl', 'en-US', 'en'],
    TR: ['tr-TR', 'tr', 'en-US', 'en'],
    MX: ['es-MX', 'es', 'en-US', 'en'],
    AR: ['es-AR', 'es', 'en-US', 'en'],
    ZA: ['en-ZA', 'en'],
    SE: ['sv-SE', 'sv', 'en-US', 'en'],
    NO: ['nb-NO', 'nb', 'en-US', 'en'],
    DK: ['da-DK', 'da', 'en-US', 'en'],
    FI: ['fi-FI', 'fi', 'en-US', 'en'],
    KR: ['ko-KR', 'ko', 'en-US', 'en'],
    CN: ['zh-CN', 'zh', 'en-US', 'en'],
    HK: ['zh-HK', 'zh', 'en-US', 'en'],
    SG: ['en-SG', 'en', 'zh-SG', 'zh'],
    IE: ['en-IE', 'en'],
    AT: ['de-AT', 'de', 'en-US', 'en']
};

function buildGeoFromIpApi(parsed) {
    if (!parsed || parsed.status !== 'success') return null;
    return {
        ip: parsed.query,
        country: parsed.country,
        countryCode: parsed.countryCode,
        region: parsed.regionName,
        city: parsed.city,
        timezone: parsed.timezone,
        languages: LANG_MAP[parsed.countryCode] || ['en-US', 'en'],
        source: 'ip-api.com'
    };
}

async function resolveProxyGeo(proxyObj, force = false) {
    if (!proxyObj) return null;

    let cache = {};
    try {
        if (fs.existsSync(GEO_CACHE_PATH)) {
            cache = JSON.parse(await fsPromises.readFile(GEO_CACHE_PATH, 'utf8'));
        }
    } catch {}
    const cacheKey = `${proxyObj.ip}:${proxyObj.port}`;
    if (!force && cache[cacheKey] && cache[cacheKey].expiresAt > Date.now()) {
        return cache[cacheKey].geo;
    }

    const tryFetch = (url) => new Promise((resolve) => {
        const req = net.request({ method: 'GET', url, redirect: 'follow', session: session.defaultSession });

        // Auth proxy manuelle OBLIGATOIRE : net.request ne déclenche pas app.on('login')
        if (proxyObj.username && proxyObj.password) {
            const auth = Buffer.from(`${proxyObj.username}:${proxyObj.password}`).toString('base64');
            req.setHeader('Proxy-Authorization', `Basic ${auth}`);
        }

        const timeout = setTimeout(() => {
            try { req.abort(); } catch {}
            log('debug', `[geo] ${url} → timeout 15s`);
            resolve({ ok: false, error: 'timeout' });
        }, 15000);

        let body = '';
        req.on('response', (response) => {
            response.on('data', (chunk) => { body += chunk.toString(); });
            response.on('end', () => {
                clearTimeout(timeout);
                resolve({ ok: true, body, status: response.statusCode });
            });
        });
        req.on('error', (err) => {
            clearTimeout(timeout);
            log('debug', `[geo] ${url} → erreur: ${err.message}`);
            resolve({ ok: false, error: err.message });
        });

        req.setHeader('User-Agent', 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36');
        req.setHeader('Cache-Control', 'no-cache');
        req.end();
    });

    let geo = null;

    // 1) ipinfo.io (HTTPS, pas de cache Cloudflare, fiable via proxy)
    try {
        const res = await tryFetch('https://ipinfo.io/json');
        if (res.ok && res.body) {
            const parsed = JSON.parse(res.body);
            if (parsed && parsed.ip && parsed.country) {
                geo = {
                    ip: parsed.ip,
                    country: parsed.country,
                    countryCode: parsed.country,
                    region: parsed.region || '',
                    city: parsed.city || '',
                    timezone: parsed.timezone || 'UTC',
                    languages: LANG_MAP[parsed.country] || ['en-US', 'en'],
                    source: 'ipinfo.io'
                };
                log('debug', `[geo] ipinfo.io OK → ${geo.countryCode} / ${geo.timezone}`);
            } else {
                log('debug', `[geo] ipinfo.io réponse invalide: ${res.body.substring(0, 100)}`);
            }
        } else if (res.error) {
            log('debug', `[geo] ipinfo.io KO → ${res.error}`);
        }
    } catch (err) {
        log('debug', `[geo] ipinfo.io parse: ${err.message}`);
    }

    // 2) Fallback ip-api.com (HTTP, pas de cache, 45 req/min)
    if (!geo) {
        try {
            const res = await tryFetch('http://ip-api.com/json/?fields=status,country,countryCode,regionName,city,timezone,query');
            if (res.ok && res.body) {
                geo = buildGeoFromIpApi(JSON.parse(res.body));
                if (geo) log('debug', `[geo] ip-api.com OK → ${geo.countryCode} / ${geo.timezone}`);
            } else if (res.error) {
                log('debug', `[geo] ip-api.com KO → ${res.error}`);
            }
        } catch (err) {
            log('debug', `[geo] ip-api.com parse: ${err.message}`);
        }
    }

    // 3) Fallback ultime
    if (!geo) {
        log('warning', `[geo] Aucun service n'a répondu via le proxy → fallback neutre US`);
        geo = {
            ip: proxyObj.ip,
            country: 'Unknown',
            countryCode: 'US',
            region: '',
            city: '',
            timezone: 'America/New_York',
            languages: ['en-US', 'en'],
            source: 'fallback'
        };
    }

    cache[cacheKey] = { geo, expiresAt: Date.now() + 24 * 3600 * 1000 };
    try {
        await fsPromises.mkdir(path.dirname(GEO_CACHE_PATH), { recursive: true });
        await fsPromises.writeFile(GEO_CACHE_PATH, JSON.stringify(cache, null, 2), 'utf8');
    } catch {}

    return geo;
}

async function loadProxyConfig() {
    try {
        aProxies = [];
        bProxies = [];
        trueProxiesEndpoint = null;

        if (!fs.existsSync(PROXY_PATH)) {
            log("warning", "proxy.txt introuvable → IP directe");
            await session.defaultSession.setProxy({ proxyRules: 'direct://' });
            updateMenu();
            return;
        }

        const content = await fsPromises.readFile(PROXY_PATH, 'utf8');
        const lines = content.split('\n');

        for (const line of lines) {
            const parsed = parseTrueProxiesLine(line);
            if (!parsed) continue;
            if (parsed.type === 'B') bProxies.push(parsed);
            else aProxies.push(parsed);
        }

        log("proxy", `TrueProxies chargé depuis proxy.txt : ${aProxies.length} A- | ${bProxies.length} B-`);
        if (aProxies.length > 0) {
            await applyProxy(0);
        } else {
            await session.defaultSession.setProxy({ proxyRules: 'direct://' });
        }
        updateMenu();
    } catch (err) {
        log("error", `Erreur configuration TrueProxies : ${err.message}`);
        await session.defaultSession.setProxy({ proxyRules: 'direct://' });
    }
}

async function applyProxy(index, rotateSession = false) {
    if (aProxies.length === 0) return;
    if (index >= aProxies.length) index = 0;
    currentProxyIndex = index;

    if (rotateSession) {
        TRUEPROXIES_DEFAULTS.sessionCounter += 1;
    }

    const baseProxy = aProxies[index];
    const activeUsername = buildTrueProxiesUsername(
        baseProxy,
        (rotateSession && TRUEPROXIES_DEFAULTS.rotateSessionOnRotate) ? TRUEPROXIES_DEFAULTS.sessionCounter : null
    );

    currentProxy = {
        ...baseProxy,
        username: activeUsername
    };
    trueProxiesEndpoint = currentProxy;

    const rules = buildElectronProxyRules(currentProxy);
    log("proxy", `TrueProxies appliqué [${currentProxy.protocol.toUpperCase()}] : ${currentProxy.ip}:${currentProxy.port}${activeUsername ? ` (user: ${activeUsername})` : ''}`);
    await session.defaultSession.setProxy({
        proxyRules: rules,
        proxyBypassRules: 'localhost'
    });

    proxyGeoProfile = await resolveProxyGeo(currentProxy);
    if (proxyGeoProfile) {
        log("proxy", `Géo proxy : ${proxyGeoProfile.countryCode} / ${proxyGeoProfile.timezone} / ${proxyGeoProfile.languages.join(',')} [${proxyGeoProfile.source}]`);
    }

    updateMenu();
}

async function rotateProxy(reloadPage = true) {
    if (aProxies.length === 0) return;
    const nextIndex = aProxies.length > 1 ? (currentProxyIndex + 1) % aProxies.length : 0;
    consecutiveEmptyReloads = 0;
    await applyProxy(nextIndex, true);
    if (reloadPage && !IGNORE_PAGE_RELOAD && mainWindow && !mainWindow.isDestroyed()) {
        delayAfterSuspiciousWindowClose = false;
        mainWindow.reload();
    }
}

// ------------------------------------------------------------------
// Cookies & Configurations
// ------------------------------------------------------------------
async function logAndSaveAvisoCookies() {
    try {
        const cookies = await session.defaultSession.cookies.get({});
        const avisoCookies = cookies.filter(c => c.domain.includes('aviso.bz') || c.domain.includes('.aviso.bz'));
        if (avisoCookies.length === 0) return;
        await fsPromises.writeFile(COOKIES_PATH, JSON.stringify(avisoCookies, null, 2), { encoding: 'utf8', flag: 'w' });
    } catch {}
}

async function loadCookies() {
    try {
        if (!fs.existsSync(COOKIES_PATH)) return;
        const content = await fsPromises.readFile(COOKIES_PATH, 'utf8');
        const cookies = JSON.parse(content);
        for (const cookie of cookies) {
            try {
                const cleanDomain = (cookie.domain || '').replace(/^\./, '');
                const protocol = cookie.secure ? 'https' : 'http';
                const cookieOptions = {
                    url: `${protocol}://${cleanDomain}${cookie.path || '/'}`,
                    name: cookie.name,
                    value: cookie.value,
                    domain: cookie.domain,
                    path: cookie.path || '/',
                    secure: cookie.secure,
                    httpOnly: cookie.httpOnly || false,
                    sameSite: cookie.sameSite || 'unspecified'
                };
                if (cookie.expirationDate) cookieOptions.expirationDate = cookie.expirationDate;
                else if (cookie.expires) cookieOptions.expirationDate = cookie.expires;
                await session.defaultSession.cookies.set(cookieOptions);
            } catch {}
        }
    } catch {}
}

async function loadWindowConfig() {
    try {
        if (fs.existsSync(CONFIG_YT_PATH)) {
            savedYouTubeConfig = JSON.parse(await fsPromises.readFile(CONFIG_YT_PATH, 'utf8'));
        }
        if (fs.existsSync(CONFIG_MAIN_PATH)) {
            savedMainConfig = JSON.parse(await fsPromises.readFile(CONFIG_MAIN_PATH, 'utf8'));
        }
    } catch {}
}

async function loadWaitDelay() {
    try {
        if (fs.existsSync(DELAY_PATH)) {
            const num = parseInt((await fsPromises.readFile(DELAY_PATH, 'utf8')).trim(), 10);
            waitDelayAfterWatch = (!isNaN(num) && num >= 0) ? num : 10;
        } else {
            waitDelayAfterWatch = 10;
        }
    } catch {
        waitDelayAfterWatch = 10;
    }
}

async function saveYouTubeWindowConfig() {
    const target = (youtubeDirectWindow && !youtubeDirectWindow.isDestroyed())
        ? youtubeDirectWindow
        : ((youtubeWindow && !youtubeWindow.isDestroyed()) ? youtubeWindow : null);
    if (!target) return;
    try {
        const config = { ...target.getBounds(), maximized: target.isMaximized() };
        await fsPromises.writeFile(CONFIG_YT_PATH, JSON.stringify(config, null, 2));
        savedYouTubeConfig = config;
        log("config", "Position YouTube sauvegardée");
    } catch {}
}

async function saveMainWindowConfig() {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    try {
        const config = { ...mainWindow.getBounds(), maximized: mainWindow.isMaximized() };
        await fsPromises.writeFile(CONFIG_MAIN_PATH, JSON.stringify(config, null, 2));
        savedMainConfig = config;
        log("config", "Position principale sauvegardée");
    } catch {}
}

// ------------------------------------------------------------------
// Son CAPTCHA & Détection
// ------------------------------------------------------------------
async function playCaptchaSound(window) {
    if (!window || window.isDestroyed()) return;
    await window.webContents.executeJavaScript(`
        (function() {
            if (!window.captchaAudio) {
                window.captchaAudio = new Audio('file://${AUDIO_PATH.replace(/\\/g, '/')}');
                window.captchaAudio.loop = true;
            }
            window.captchaAudio.play().catch(() => {});
        })()
    `).catch(() => {});
}

function stopCaptchaSound(window) {
    if (!window || window.isDestroyed()) return;
    window.webContents.executeJavaScript(`
        if (window.captchaAudio) {
            window.captchaAudio.pause();
            window.captchaAudio.currentTime = 0;
        }
    `).catch(() => {});
}

function enterCaptchaMode(window) {
    if (IGNORE_RECAPTCHA) return;
    log("captcha", "ENTRÉE EN MODE CAPTCHA - Plein écran + alarme");
    captchaDetected = true;
    isInSensitiveState = true;
    if (isReCaptchaMode) clearYoutubeForceTimeout();
    stopTitleMonitoring();
    stopYoutubeVideoMonitor();
    if (window && !window.isDestroyed()) {
        window.setFullScreen(true);
        window.setAlwaysOnTop(true, 'screen-saver');
        window.focus();
        playCaptchaSound(window);
        window.flashFrame(true);
    }
    updateMenu();
}

function exitCaptchaMode(window) {
    captchaDetected = false;
    isFullScreenFromTitle = false;
    isInSensitiveState = false;
    isResolvingCaptcha = false;
    isReCaptchaMode = false;
    resetYoutubeTimeout();

    if (window && !window.isDestroyed()) {
        window.setFullScreen(false);
        window.setAlwaysOnTop(false);
        startTitleMonitoring(window);
        if (savedYouTubeConfig) {
            const { x, y, width, height } = savedYouTubeConfig;
            window.setBounds({ x: Math.round(x), y: Math.round(y), width: Math.round(width), height: Math.round(height) });
        }
        stopCaptchaSound(window);
        window.flashFrame(false);
    }

    if (!IGNORE_YOUTUBE_DETECTION && !captchaDetectionInterval && window && !window.isDestroyed()) {
        captchaDetectionInterval = setInterval(() => {
            if (!window || window.isDestroyed()) return;
            checkAndHandleCaptcha(window);
        }, 5000);
    }
    updateMenu();
}

function resetYoutubeTimeout() {
    clearYoutubeForceTimeout();
    if (IGNORE_YOUTUBE_DETECTION) return;
    if (youtubeDirectWindow && !youtubeDirectWindow.isDestroyed()) {
        youtubeForceCloseTimeout = setTimeout(() => {
            if (youtubeDirectWindow && !youtubeDirectWindow.isDestroyed()) {
                youtubeDirectWindow.close();
            }
            safeReloadMainWindow();
        }, MAX_TIME_IN_YOUTUBE);
    }
}

async function runDetectorScript(window) {
    if (fs.existsSync(CAPTCHA_DETECTOR_V2_PATH)) {
        const v2Script = fs.readFileSync(CAPTCHA_DETECTOR_V2_PATH, 'utf8');
        const resV2 = await window.webContents.executeJavaScript(v2Script, true);
        if (resV2 && resV2.detected) return resV2;
    }
    if (fs.existsSync(CAPTCHA_DETECTOR_V1_PATH)) {
        const v1Script = fs.readFileSync(CAPTCHA_DETECTOR_V1_PATH, 'utf8');
        const resV1 = await window.webContents.executeJavaScript(v1Script, true);
        if (resV1) return resV1;
    }
    return null;
}

async function checkAndHandleCaptcha(window) {
    if (IGNORE_RECAPTCHA) {
        automationPaused = false;
        isReCaptchaMode = false;
        captchaDetected = false;
        isResolvingCaptcha = false;
        return false;
    }
    if (!window || window.isDestroyed()) return false;
    try {
        await runDetectorScript(window);
        return false;
    } catch {
        return false;
    }
}

// ------------------------------------------------------------------
// Injection du profil géo dans le preload
// ------------------------------------------------------------------
function buildGeoAdditionalArgs() {
    const args = [];
    if (proxyGeoProfile) {
        args.push(`--geo-timezone=${proxyGeoProfile.timezone}`);
        args.push(`--geo-languages=${proxyGeoProfile.languages.join(',')}`);
        args.push(`--geo-country=${proxyGeoProfile.countryCode}`);
    }
    args.push(`--profile-instance=${instanceName}`);
    return args;
}

// ------------------------------------------------------------------
// Diagnostic preload (nouvelle API Electron 30+)
// ------------------------------------------------------------------
function attachPreloadDiagnostics(window, label = 'principale') {
    if (!window || window.isDestroyed()) return;

    window.webContents.on('preload-error', (event, preloadPath, error) => {
        console.error(`❌ PRELOAD ERROR (${label}):`, preloadPath, error);
        log('error', `Preload crash (${label}) : ${error.message}`);
    });

    window.webContents.on('console-message', (event) => {
        const message = (event && event.message) ? event.message : '';
        if (typeof message !== 'string') return;
        if (
            message.includes('FINGERPRINT-V4') ||
            message.includes('[PRELOAD]') ||
            message.includes('Error') ||
            message.includes('error')
        ) {
            console.log(`PRELOAD LOG (${label}):`, message);
        }
    });
}

// ------------------------------------------------------------------
// Création fenêtres
// ------------------------------------------------------------------
async function createWindow() {
    await loadWindowConfig();
    await loadCookies();
    if (onlyYoutubeMode) {
        log("info", "Mode 5 → YouTube direct");
        openYoutubeDirect(YOUTUBE_HOME);
        return;
    }

    mainWindow = new BrowserWindow({
        width: 1200,
        height: 800,
        show: mainShow,
        webPreferences: {
            nodeIntegration: false,
            contextIsolation: true,
            preload: PRELOAD_PATH,
            additionalArguments: buildGeoAdditionalArgs()
        }
    });

    attachPreloadDiagnostics(mainWindow, 'principale');

    mainWindow.on('resize', () => scheduleMainWindowZoomUpdate(mainWindow));

    if (savedMainConfig) {
        setTimeout(() => {
            if (!mainWindow || mainWindow.isDestroyed()) return;
            try {
                if (savedMainConfig.maximized) mainWindow.maximize();
                else {
                    const { x, y, width, height } = savedMainConfig;
                    mainWindow.setBounds({ x: Math.round(x), y: Math.round(y), width: Math.round(width), height: Math.round(height) });
                }
            } catch {}
        }, 300);
    }

    mainWindow.loadURL(TARGET_URL);
    attachContextMenu(mainWindow);

    mainWindow.webContents.on('did-start-loading', async () => {
        await applyOnlyFaucetCaptchaMove(mainWindow);
    });

    mainWindow.webContents.on('dom-ready', async () => {
        await applyOnlyFaucetCaptchaMove(mainWindow);
    });

    mainWindow.webContents.on('did-finish-load', async () => {
        await applyOnlyFaucetCaptchaMove(mainWindow);
        updateMainWindowZoom(mainWindow);
        attachContextMenu(mainWindow);
        if (freezeReloadTimeout) {
            clearTimeout(freezeReloadTimeout);
            freezeReloadTimeout = null;
        }
        freezeReloadInProgress = false;
        automationRunning = false;
        taskClickInProgress = false;
        taskProcessInProgress = false;
        challengeCaptureInProgress = false;
        lastCapturedChallengeKey = null;
        lastOnlyFaucetStateKey = null;
        lastClaimClickTime = 0;
        mcPromptDetectedAt = null;
        lastLogTimestamp = Date.now();
        await logAndSaveAvisoCookies();
        if (IGNORE_LOAD_DELAY) {
            startAutomation();
        } else {
            setTimeout(startAutomation, 8000);
        }
    });

    mainWindow.webContents.setWindowOpenHandler(() => {
        return {
            action: 'allow',
            overrideBrowserWindowOptions: {
                width: 1280,
                height: 720,
                show: false,
                resizable: true,
                minimizable: true,
                maximizable: true,
                webPreferences: {
                    nodeIntegration: false,
                    contextIsolation: true,
                    webSecurity: true,
                    preload: PRELOAD_PATH,
                    additionalArguments: buildGeoAdditionalArgs()
                }
            }
        };
    });

    app.on('browser-window-created', (event, window) => {
        if (window !== mainWindow) {
            youtubeWindow = window;
            youtubeWindowCreated = true;
            attachContextMenu(window);
            attachPreloadDiagnostics(window, 'secondaire');

            if (savedYouTubeConfig) {
                try {
                    if (savedYouTubeConfig.maximized) window.maximize();
                    else {
                        const { x, y, width, height } = savedYouTubeConfig;
                        window.setBounds({ x: Math.round(x), y: Math.round(y), width: Math.round(width), height: Math.round(height) }, false);
                    }
                } catch {
                    window.center();
                }
            } else {
                window.center();
            }

            if (youtubeShow) window.show();

            if (!IGNORE_YOUTUBE_DETECTION) {
                window.webContents.on('will-navigate', (e, url) => checkAndLogPotentialYoutubeLink(url, window));
                window.webContents.on('did-navigate', (e, url) => checkAndLogPotentialYoutubeLink(url, window));
                window.webContents.on('will-redirect', (e, oldUrl, newUrl, isMainFrame) => {
                    if (isMainFrame) checkAndLogPotentialYoutubeLink(newUrl, window);
                });
                window.webContents.on('did-redirect', (e, oldUrl, newUrl, isMainFrame) => {
                    if (isMainFrame) checkAndLogPotentialYoutubeLink(newUrl, window);
                });
            }

            window.webContents.on('did-finish-load', () => {
                attachContextMenu(window);
                startTitleMonitoring(window);
            });

            window.on('closed', () => {
                stopTitleMonitoring();
                stopYoutubeVideoMonitor();
                delayAfterSuspiciousWindowClose = false;
                if (IGNORE_SECONDARY_WINDOW_CLOSE) return;
                const now = Date.now();
                if (now - lastTaskClickTime < 10000) {
                    if (checkSecondaryWindowsTimeout) clearTimeout(checkSecondaryWindowsTimeout);
                    checkSecondaryWindowsTimeout = setTimeout(() => {
                        const allWindows = BrowserWindow.getAllWindows();
                        if (allWindows.length === 1 && allWindows[0] === mainWindow) {
                            safeReloadMainWindow();
                        }
                    }, 1000);
                }
            });
        }
    });
}

app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit();
});

function closeAllSecondaryWindows() {
    stopYoutubeVideoMonitor();
    clearYoutubeForceTimeout();
    resetAllBlockingFlags();
    BrowserWindow.getAllWindows().forEach((win) => {
        if (win !== mainWindow && !win.isDestroyed()) win.close();
    });
    youtubeWindow = null;
    youtubeWindowCreated = false;
    if (youtubeDirectWindow && !youtubeDirectWindow.isDestroyed()) youtubeDirectWindow.close();
    youtubeDirectWindow = null;
    currentTaskTargetUrl = null;
    lastLoggedUrl = null;
}

// ------------------------------------------------------------------
// Surveillance du titre & clic souris natif
// ------------------------------------------------------------------
let titleMonitoringInterval = null;
let isFullScreenFromTitle = false;

async function clickElementLikeMouse(window, modeTarget) {
    if (!window || window.isDestroyed()) return { clicked: false };

    try {
        const zoomFactor = window.webContents.getZoomFactor() || 1;

        const targetInfo = await window.webContents.executeJavaScript(`
            (function() {
                function isElementActuallyVisible(el) {
                    if (!el || !el.getBoundingClientRect) return false;
                    if (el.hidden || el.getAttribute('aria-hidden') === 'true') return false;
                    const rect = el.getBoundingClientRect();
                    if (rect.width <= 1 || rect.height <= 1) return false;
                    let cur = el;
                    while (cur && cur !== document.documentElement) {
                        const style = window.getComputedStyle(cur);
                        if (!style) return false;
                        if (style.display === 'none' || style.visibility === 'hidden') return false;
                        if (parseFloat(style.opacity || '1') <= 0.01) return false;
                        if (cur.hasAttribute && cur.hasAttribute('hidden')) return false;
                        cur = cur.parentElement;
                    }
                    return true;
                }

                function collectElements(root, selector, acc = []) {
                    if (!root || !root.querySelectorAll) return acc;
                    acc.push(...root.querySelectorAll(selector));
                    const all = root.querySelectorAll('*');
                    for (const el of all) {
                        if (el.shadowRoot) collectElements(el.shadowRoot, selector, acc);
                        if (el.tagName === 'IFRAME') {
                            try {
                                if (el.contentDocument) collectElements(el.contentDocument, selector, acc);
                            } catch {}
                        }
                    }
                    return acc;
                }

                let target = null;
                let label = '';

                if (${JSON.stringify(modeTarget)} === 'mc-box') {
                    const boxes = collectElements(document, 'span.mc-box');
                    target = boxes.find(el =>
                        isElementActuallyVisible(el) && el.getAttribute('aria-disabled') !== 'true'
                    );
                    label = 'span.mc-box';
                } else if (${JSON.stringify(modeTarget)} === 'claim-now') {
                    const ariaBtn = collectElements(document, 'button[aria-label="Claim reward"]');
                    const allBtns = collectElements(document, 'button');
                    target = ariaBtn.find(el => isElementActuallyVisible(el) && !el.disabled) ||
                        allBtns.find(el => {
                            const txt = (el.innerText || el.textContent || '').trim().toLowerCase();
                            return (txt.includes('claim now') || txt === 'claim') && isElementActuallyVisible(el) && !el.disabled;
                        });
                    label = target ? ((target.innerText || target.textContent || '').trim() || 'Claim reward') : 'Claim Now';
                } else if (${JSON.stringify(modeTarget)} === 'verify') {
                    const verifyCandidates = [
                        ...collectElements(document, 'button.mc-btn.mc-primary'),
                        ...collectElements(document, 'button[id^="vf_"]'),
                        ...collectElements(document, '.mc-gate button'),
                        ...collectElements(document, 'form button[type="button"]')
                    ];
                    target = verifyCandidates.find(el => isElementActuallyVisible(el) && !el.disabled);
                    label = target ? ((target.innerText || target.textContent || '').trim() || 'Verify') : 'Verify';
                }

                if (!target) return { found: false };

                target.scrollIntoView({ block: 'center', behavior: 'instant' });
                const rect = target.getBoundingClientRect();
                if (rect.width <= 0 || rect.height <= 0) return { found: false };

                const offsetX = (Math.random() * 4 - 2);
                const offsetY = (Math.random() * 4 - 2);
                const clientX = Math.round(rect.left + (rect.width / 2) + offsetX);
                const clientY = Math.round(rect.top + (rect.height / 2) + offsetY);

                return { found: true, label, clientX, clientY };
            })()
        `);

        if (!targetInfo || !targetInfo.found) return { clicked: false };

        const nativeX = Math.round(targetInfo.clientX * zoomFactor);
        const nativeY = Math.round(targetInfo.clientY * zoomFactor);

        await moveMouseNaturally(window, lastMouseX, lastMouseY, nativeX, nativeY);
        await new Promise(r => setTimeout(r, Math.max(20, Math.round(gaussianRandom(60, 25)))));
        window.webContents.sendInputEvent({ type: 'mouseDown', x: nativeX, y: nativeY, button: 'left', clickCount: 1 });
        await new Promise(r => setTimeout(r, Math.max(20, Math.round(gaussianRandom(55, 15)))));
        window.webContents.sendInputEvent({ type: 'mouseUp', x: nativeX, y: nativeY, button: 'left', clickCount: 1 });

        lastMouseX = nativeX;
        lastMouseY = nativeY;

        return { clicked: true, label: targetInfo.label, x: nativeX, y: nativeY };
    } catch {
        return { clicked: false };
    }
}

async function clickStartWatchingButton(window) {
    if (IGNORE_YOUTUBE_DETECTION || !window || window.isDestroyed()) return false;
    try {
        const rectInfo = await window.webContents.executeJavaScript(`
            (function() {
                const btn = document.getElementById('youtube_views-channel-link') || document.querySelector('a.youtube_views-channel-button');
                if (!btn) return null;
                btn.scrollIntoView({ block: 'center', behavior: 'instant' });
                const r = btn.getBoundingClientRect();
                if (r.width <= 0 || r.height <= 0) return null;
                return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
            })()
        `);
        if (!rectInfo) return false;
        await sendNativeMouseClick(window, rectInfo.x, rectInfo.y);
        return true;
    } catch {
        return false;
    }
}

function startTitleMonitoring(window) {
    if (IGNORE_YOUTUBE_DETECTION) return;
    if (titleMonitoringInterval) clearInterval(titleMonitoringInterval);
    let buttonClicked = false;

    titleMonitoringInterval = setInterval(async () => {
        if (!window || window.isDestroyed()) {
            if (titleMonitoringInterval) clearInterval(titleMonitoringInterval);
            return;
        }
        try {
            const title = window.getTitle();
            const shouldBeFullScreen = title.includes('Инструкция к задаче') || title.includes('Просмотр видео');
            if (shouldBeFullScreen) {
                if (!isFullScreenFromTitle) {
                    isFullScreenFromTitle = true;
                    isInSensitiveState = true;
                    window.setFullScreen(true);
                    window.setAlwaysOnTop(true, 'screen-saver');
                    window.focus();
                }
                if (!buttonClicked) {
                    const clicked = await clickStartWatchingButton(window);
                    if (clicked) {
                        buttonClicked = true;
                        window.setFullScreen(false);
                        window.setAlwaysOnTop(false);
                        isFullScreenFromTitle = false;
                        isInSensitiveState = false;
                    }
                }
            } else if (isFullScreenFromTitle && !shouldBeFullScreen) {
                isFullScreenFromTitle = false;
                isInSensitiveState = false;
                window.setFullScreen(false);
                window.setAlwaysOnTop(false);
            }
        } catch {}
    }, 1000);
}

function stopTitleMonitoring() {
    if (titleMonitoringInterval) {
        clearInterval(titleMonitoringInterval);
        titleMonitoringInterval = null;
        isFullScreenFromTitle = false;
        isInSensitiveState = false;
    }
}

// ------------------------------------------------------------------
// Moniteur vidéo YouTube
// ------------------------------------------------------------------
function clearYoutubeForceTimeout() {
    if (youtubeForceCloseTimeout) {
        clearTimeout(youtubeForceCloseTimeout);
        youtubeForceCloseTimeout = null;
    }
}

function startYoutubeVideoMonitor(expectedTime) {
    if (IGNORE_YOUTUBE_DETECTION) return;
    stopYoutubeVideoMonitor();
    currentTaskRequiredTime = expectedTime;
    youtubeVideoStartTime = Date.now();
    youtubeVideoFullyWatched = false;
    handleVideoWatchedEnoughCalled = false;
    rewardClaimedWhileWatching = false;

    youtubeVideoMonitorInterval = setInterval(async () => {
        if (!youtubeDirectWindow || youtubeDirectWindow.isDestroyed()) {
            stopYoutubeVideoMonitor();
            return;
        }

        try {
            const videoData = await youtubeDirectWindow.webContents.executeJavaScript(`
                (function() {
                    const video = document.querySelector('video');
                    const player = document.querySelector('#movie_player');
                    if (!video) return { found: false };
                    const isAd = player && (player.classList.contains('ad-showing') || player.classList.contains('ad-interrupting'));
                    return { found: true, current: video.currentTime, duration: video.duration, ended: video.ended, isAd };
                })()
            `);

            if (!videoData || !videoData.found) {
                if ((Date.now() - youtubeVideoStartTime) / 1000 > 60) handleVideoWatchedEnough();
                return;
            }

            if (videoData.isAd) {
                youtubeVideoStartTime = Date.now();
                if (!youtubeDirectWindow.isFullScreen()) youtubeDirectWindow.setFullScreen(true);
                return;
            } else if (youtubeDirectWindow.isFullScreen()) {
                youtubeDirectWindow.setFullScreen(false);
            }

            const effectiveTime = (videoData.duration > 0 && videoData.duration < currentTaskRequiredTime)
                ? videoData.duration
                : currentTaskRequiredTime;

            if ((videoData.current >= effectiveTime || videoData.ended) && !youtubeVideoFullyWatched) {
                youtubeVideoFullyWatched = true;
                setTimeout(() => handleVideoWatchedEnough(), 1500);
            }
        } catch {}
    }, 1000);
}

function stopYoutubeVideoMonitor() {
    if (youtubeVideoMonitorInterval) {
        clearInterval(youtubeVideoMonitorInterval);
        youtubeVideoMonitorInterval = null;
        youtubeVideoFullyWatched = false;
        currentTaskRequiredTime = 0;
        rewardClaimedWhileWatching = false;
    }
}

async function handleVideoWatchedEnough() {
    if (handleVideoWatchedEnoughCalled) return;
    handleVideoWatchedEnoughCalled = true;
    clearYoutubeForceTimeout();
    stopYoutubeVideoMonitor();

    const windowToClose = youtubeDirectWindow;
    const videoId = currentTaskTargetUrl ? extractVideoId(currentTaskTargetUrl) : null;

    await new Promise(r => setTimeout(r, waitDelayAfterWatch * 1000));
    if (windowToClose && !windowToClose.isDestroyed()) windowToClose.close();
    if (videoId) releaseVideoLock(videoId);

    resetAllBlockingFlags();
    automationRunning = false;

    setTimeout(() => {
        startAutomation();
    }, getRandomDelay(1500, 3500));
}

function checkAndLogPotentialYoutubeLink(url, win) {
    if (IGNORE_YOUTUBE_DETECTION) return;
    if (!url) return;
    const finalUrl = cleanYoutubeUrl(url);
    if (!finalUrl || (!finalUrl.includes('youtube.com/watch') && !finalUrl.includes('youtu.be/'))) return;
    if (finalUrl === lastLoggedUrl) return;

    currentTaskTargetUrl = finalUrl;
    lastLoggedUrl = finalUrl;
    const videoId = extractVideoId(finalUrl);

    if (captchaDetectionInterval) {
        clearInterval(captchaDetectionInterval);
        captchaDetectionInterval = null;
    }
    if (youtubeWindow && !youtubeWindow.isDestroyed()) {
        youtubeWindow.close();
        youtubeWindow = null;
    }
    if (!videoId && youtubeDirectWindow && !youtubeDirectWindow.isDestroyed()) return;

    attemptOpenYoutubeWithLock(videoId, finalUrl);
}

async function attemptOpenYoutubeWithLock(videoId, youtubeUrl) {
    if (IGNORE_YOUTUBE_DETECTION) return;
    if (IGNORE_VIDEO_LOCK || !videoId) {
        waitingForVideoUnlock = null;
        if (waitingUnlockInterval) {
            clearInterval(waitingUnlockInterval);
            waitingUnlockInterval = null;
        }
        openYoutubeDirect(youtubeUrl);
        return;
    }
    if (acquireVideoLock(videoId)) {
        waitingForVideoUnlock = null;
        isInSensitiveState = false;
        if (waitingUnlockInterval) {
            clearInterval(waitingUnlockInterval);
            waitingUnlockInterval = null;
        }
        openYoutubeDirect(youtubeUrl);
        return;
    }
    if (!waitingForVideoUnlock) {
        waitingForVideoUnlock = videoId;
        waitingStartTime = Date.now();
        isInSensitiveState = true;
        if (waitingUnlockInterval) clearInterval(waitingUnlockInterval);
        waitingUnlockInterval = setInterval(async () => {
            if (!waitingForVideoUnlock) {
                clearInterval(waitingUnlockInterval);
                waitingUnlockInterval = null;
                return;
            }
            if (Date.now() - waitingStartTime > 15 * 60 * 1000) {
                waitingForVideoUnlock = null;
                isInSensitiveState = false;
                clearInterval(waitingUnlockInterval);
                waitingUnlockInterval = null;
                startAutomation();
                return;
            }
            await new Promise(r => setTimeout(r, getRandomDelay(0, 3000)));
            if (acquireVideoLock(videoId)) {
                waitingForVideoUnlock = null;
                isInSensitiveState = false;
                clearInterval(waitingUnlockInterval);
                waitingUnlockInterval = null;
                openYoutubeDirect(youtubeUrl);
            }
        }, 10000);
    }
}

function openYoutubeDirect(youtubeUrl) {
    const videoId = extractVideoId(youtubeUrl);
    if (youtubeDirectWindow && !youtubeDirectWindow.isDestroyed()) youtubeDirectWindow.close();
    stopYoutubeVideoMonitor();
    clearYoutubeForceTimeout();
    resetAllBlockingFlags();

    youtubeDirectWindow = new BrowserWindow({
        width: 1280,
        height: 720,
        show: youtubeShow,
        webPreferences: {
            nodeIntegration: false,
            contextIsolation: true,
            preload: PRELOAD_PATH,
            additionalArguments: buildGeoAdditionalArgs()
        }
    });

    attachPreloadDiagnostics(youtubeDirectWindow, 'youtube-direct');

    youtubeDirectWindow.on('resize', () => scheduleYoutubeZoomUpdate(youtubeDirectWindow));
    attachContextMenu(youtubeDirectWindow);
    isNewYoutubeWindowOpen = true;

    if (!IGNORE_YOUTUBE_DETECTION) {
        youtubeForceCloseTimeout = setTimeout(() => {
            if (youtubeDirectWindow && !youtubeDirectWindow.isDestroyed()) youtubeDirectWindow.close();
            safeReloadMainWindow();
        }, MAX_TIME_IN_YOUTUBE);
    }

    if (savedYouTubeConfig) {
        try {
            if (savedYouTubeConfig.maximized) youtubeDirectWindow.maximize();
            else {
                const { x, y, width, height } = savedYouTubeConfig;
                youtubeDirectWindow.setBounds({ x: Math.round(x), y: Math.round(y), width: Math.round(width), height: Math.round(height) });
            }
        } catch {
            youtubeDirectWindow.center();
        }
    } else {
        youtubeDirectWindow.center();
    }

    youtubeDirectWindow.loadURL(youtubeUrl);

    youtubeDirectWindow.webContents.on('did-finish-load', () => {
        updateYoutubeZoom(youtubeDirectWindow);
        attachContextMenu(youtubeDirectWindow);
        if (!IGNORE_YOUTUBE_DETECTION && currentTaskRequiredTime > 0) {
            setTimeout(() => startYoutubeVideoMonitor(currentTaskRequiredTime), 3000);
        }
    });

    youtubeDirectWindow.on('closed', () => {
        clearYoutubeForceTimeout();
        stopYoutubeVideoMonitor();
        youtubeDirectWindow = null;
        isNewYoutubeWindowOpen = false;
        rewardClaimedWhileWatching = false;
        if (videoId) releaseVideoLock(videoId);
        if (onlyYoutubeMode) app.quit();
    });
}

// ------------------------------------------------------------------
// Détection état OnlyFaucet & boucle principale
// ------------------------------------------------------------------
async function detectOnlyFaucetPageState(window) {
    if (!window || window.isDestroyed()) {
        return { hasMcBox: false, hasMcCard: false, hasMcCardReady: false, hasMcPromptB: false, hasClaimNow: false, hasSuccess: false };
    }
    return window.webContents.executeJavaScript(`
        (function() {
            function isVisible(el) {
                if (!el || !el.getBoundingClientRect) return false;
                if (el.hidden || el.getAttribute('aria-hidden') === 'true') return false;
                const rect = el.getBoundingClientRect();
                if (rect.width <= 1 || rect.height <= 1) return false;
                let cur = el;
                while (cur && cur !== document.documentElement) {
                    const style = window.getComputedStyle(cur);
                    if (!style) return false;
                    if (style.display === 'none' || style.visibility === 'hidden') return false;
                    if (parseFloat(style.opacity || '1') <= 0.01) return false;
                    if (cur.hasAttribute && cur.hasAttribute('hidden')) return false;
                    cur = cur.parentElement;
                }
                return true;
            }

            const bodyText = (document.body?.innerText || '').toLowerCase();
            const hasMcBox = Array.from(document.querySelectorAll('span.mc-box')).some(el =>
                isVisible(el) && el.getAttribute('aria-disabled') !== 'true'
            );

            const cards = Array.from(document.querySelectorAll('.mc-card'));
            const activeCard = cards.find(card => {
                if (!isVisible(card)) return false;
                const expired = card.querySelector('.mc-expired');
                if (expired && isVisible(expired)) return false;
                return true;
            });

            const hasMcCard = !!activeCard;
            let hasMcCardReady = false;
            if (activeCard) {
                const ref = activeCard.querySelector('.mc-ref');
                const stage = activeCard.querySelector('.mc-stage');
                const title = document.querySelector('div.mc-prompt b')?.innerText?.trim();
                hasMcCardReady = !!(ref && stage && isVisible(ref) && isVisible(stage) && title);
            }

            const claimBtn = document.querySelector('button[aria-label="Claim reward"]') ||
                Array.from(document.querySelectorAll('button')).find(el => {
                    const txt = (el.innerText || el.textContent || '').trim().toLowerCase();
                    return (txt.includes('claim now') || txt === 'claim') && isVisible(el) && !el.disabled;
                });
            const hasClaimNow = !!(claimBtn && isVisible(claimBtn) && !claimBtn.disabled);
            const hasSuccess = bodyText.includes('claimed') || bodyText.includes('faucetpay');

            const promptB = document.querySelector('div.mc-prompt b');
            const hasMcPromptB = !!(promptB && isVisible(promptB) && (promptB.innerText || promptB.textContent || '').trim().length > 0);
            return { hasMcBox, hasMcCard, hasMcCardReady, hasMcPromptB, hasClaimNow, hasSuccess };
        })()
    `);
}

function scheduleNextAutomation(delayMs = 0) {
    if (automationLoopTimer) clearTimeout(automationLoopTimer);
    if (IGNORE_LOOP_DELAY) {
        automationLoopTimer = setTimeout(() => startAutomation(), 0);
    } else {
        automationLoopTimer = setTimeout(() => startAutomation(), delayMs);
    }
}

async function startAutomation() {
    if (!IGNORE_CONCURRENCY_LOCKS && automationRunning) {
        scheduleNextAutomation(getRandomDelay(1000, 2000));
        return;
    }
    automationRunning = true;

    lastLogTimestamp = Date.now();
    automationPaused = false;
    isReCaptchaMode = false;
    captchaDetected = false;
    isResolvingCaptcha = false;
    delayAfterSuspiciousWindowClose = false;
    waitingForVideoUnlock = null;

    if (onlyYoutubeMode) {
        automationRunning = false;
        return;
    }

    if (!IGNORE_ACTIVE_SLOT_WAIT) {
        const canRun = await tryTakeActiveSlot();
        if (!canRun) {
            automationRunning = false;
            setTimeout(startAutomation, getRandomDelay(6000, 12000));
            return;
        }
    }

    if (!mainWindow || mainWindow.isDestroyed() || mainWindow.webContents.isLoading()) {
        automationRunning = false;
        scheduleNextAutomation(100);
        return;
    }

    let state = null;
    try {
        await applyOnlyFaucetCaptchaMove(mainWindow);
        state = await detectOnlyFaucetPageState(mainWindow);
        const key = JSON.stringify(state);
        if (key !== lastOnlyFaucetStateKey) {
            lastOnlyFaucetStateKey = key;
            log("info", `OnlyFaucet → mc-box:${state.hasMcBox} | mc-card:${state.hasMcCard} (ready:${state.hasMcCardReady}) | claim:${state.hasClaimNow}`);
        }
        isInSensitiveState = state.hasMcCard;

        if (!state.hasMcCard) {
            lastCapturedChallengeKey = null;
            mcPromptDetectedAt = null;
        } else if (state.hasMcPromptB) {
            if (!mcPromptDetectedAt) {
                mcPromptDetectedAt = Date.now();
                log("info", "⏳ div.mc-prompt b détecté → attente de 100 ms avant capture...");
            }
        } else {
            mcPromptDetectedAt = null;
        }

        const promptWaitElapsedMs = mcPromptDetectedAt ? (Date.now() - mcPromptDetectedAt) : 0;
        const promptReadyAfter100ms = Boolean(state.hasMcPromptB && mcPromptDetectedAt && promptWaitElapsedMs >= 100);

        const canCapture = IGNORE_CONCURRENCY_LOCKS
            ? true
            : (!challengeCaptureInProgress && !renderJobInFlight);

        if (state.hasMcCard && state.hasMcCardReady && promptReadyAfter100ms && canCapture) {
            mcPromptDetectedAt = null;
            await captureBuildCompositeAndSendToRender(mainWindow);
        } else if (state.hasClaimNow && !state.hasMcCard && (Date.now() - lastClaimClickTime > 2000)) {
            if (COMPOSITE_OPTIONS.claimDelayMs > 0) {
                await new Promise(r => setTimeout(r, COMPOSITE_OPTIONS.claimDelayMs));
            }
            const claimRes = await clickElementLikeMouse(mainWindow, 'claim-now');
            if (claimRes.clicked) {
                lastClaimClickTime = Date.now();
                log("task", `🖱️ Clic immédiat (0s) sur "${claimRes.label}" à (${claimRes.x}, ${claimRes.y})`);
            }
        } else if (state.hasMcBox && !state.hasMcCard && (IGNORE_CONCURRENCY_LOCKS || !taskClickInProgress) && (Date.now() - lastTaskClickTime > 3500)) {
            taskClickInProgress = true;
            const boxRes = await clickElementLikeMouse(mainWindow, 'mc-box');
            if (boxRes.clicked) {
                lastTaskClickTime = Date.now();
                taskJustClicked = true;
                log("task", `🖱️ Clic souris sur span.mc-box à (${boxRes.x}, ${boxRes.y})`);
                setTimeout(() => {
                    taskJustClicked = false;
                    taskClickInProgress = false;
                }, 1500);
            } else {
                taskClickInProgress = false;
            }
        }

        if (state.hasSuccess && !state.hasClaimNow && !state.hasMcCard) {
            successCount++;
            consecutiveEmptyReloads = 0;
        }
    } catch (err) {
        log("debug", `État OnlyFaucet : ${err.message}`);
    }

    automationRunning = false;
    const nextDelay = (state?.hasMcCard || state?.hasClaimNow || state?.hasMcBox)
        ? getRandomDelay(150, 300)
        : getRandomDelay(1000, 2000);
    scheduleNextAutomation(nextDelay);
}

app.on('login', (event, webContents, request, authInfo, callback) => {
    if (currentProxy && authInfo.isProxy) {
        callback(currentProxy.username, currentProxy.password);
    }
});

app.on('will-quit', () => {
    if (automationLoopTimer) clearTimeout(automationLoopTimer);
    closeRenderSocket();
    releaseActiveSlot();
});
app.on('window-all-closed', releaseActiveSlot);

app.whenReady().then(async () => {
    app.commandLine.appendSwitch('disable-blink-features', 'AutomationControlled');
    app.commandLine.appendSwitch('disable-gpu');
    app.commandLine.appendSwitch('no-sandbox');
    app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');

    updateMenu();
    ensureOnlyFaucetPreloadRegistered();
    await loadProxyConfig();
    await loadWaitDelay();
    await createWindow();

    startInactivityWatcher();
});