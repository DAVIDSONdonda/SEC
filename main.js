const { app, BrowserWindow, session, Menu } = require('electron');
const path = require('path');
const fs = require('fs');
const fsPromises = require('fs').promises;
const captchaSolver = require('./captcha_solver.js');

// ------------------------------------------------------------------
// CONFIGURATION DES SWITCHES DE LIGNE DE COMMANDE (TLS, WebRTC, etc.)
// ------------------------------------------------------------------
app.commandLine.appendSwitch('enable-features', 'PermuteTLSExtensions');
app.commandLine.appendSwitch('disable-webrtc-hw-decoding');
app.commandLine.appendSwitch('disable-webrtc-hw-encoding');
app.commandLine.appendSwitch('force-webrtc-ip-handling-policy', 'default_public_interface_only');
app.commandLine.appendSwitch('disable-webrtc-encryption');
app.commandLine.appendSwitch('disable-features', 'WebRtcHideLocalIpsWithMdns');
const ciphersToBlacklist = [
    'TLS_ECDHE_RSA_WITH_AES_128_GCM_SHA256',
    'TLS_ECDHE_ECDSA_WITH_AES_128_GCM_SHA256'
];
if (Math.random() > 0.5) {
    app.commandLine.appendSwitch('cipher-suite-blacklist', ciphersToBlacklist.join(','));
}

// ------------------------------------------------------------------
// CONFIGURATION RENDER WEBSOCKET, COMPOSITE & RECHARGEMENTS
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

// Fichiers liés du projet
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
}

function checkInactivityAndRestart() {
    if (freezeReloadInProgress) return;
    if (isInSensitiveState || captchaDetected || isFullScreenFromTitle || waitingForVideoUnlock || taskJustClicked || isResolvingCaptcha || challengeCaptureInProgress || renderJobInFlight) {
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
            if (!automationPaused && mainWindow && !mainWindow.isDestroyed()) {
                log("warning", "Le rechargement n’a pas terminé → nouvelle tentative forcée");
                mainWindow.webContents.reloadIgnoringCache();
                freezeReloadInProgress = true;
                freezeReloadTimeout = setTimeout(() => {
                    if (freezeReloadInProgress && mainWindow && !mainWindow.isDestroyed()) {
                        log("warning", "Second essai de rechargement après gel");
                        mainWindow.webContents.reloadIgnoringCache();
                    }
                }, 30000);
            }
        }, 30000);
        setTimeout(() => {
            if (!automationPaused && mainWindow && !mainWindow.isDestroyed()) {
                log("info", "→ Rechargement auto après détection d'inactivité");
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
        if (automationPaused) return;
        checkInactivityAndRestart();
    }, 15000);
}

// ==========================================================================
// WEBSOCKET RENDER + COMPOSITE (200%, SANS GRILLE, MOBILE) + CLICS & VERIFY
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

            if (data.type === 'reload_page') {
                renderJobInFlight = false;
                if (pendingRenderJob) {
                    clearTimeout(pendingRenderJob.timer);
                    pendingRenderJob = null;
                }
                safeReloadMainWindow();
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
    if (renderJobInFlight || pendingRenderJob) {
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

async function sendNativeMouseClick(window, clientX, clientY) {
    if (!window || window.isDestroyed()) return false;
    const zoomFactor = window.webContents.getZoomFactor() || 1;
    const nativeX = Math.round(clientX * zoomFactor);
    const nativeY = Math.round(clientY * zoomFactor);

    window.webContents.sendInputEvent({ type: 'mouseMove', x: nativeX, y: nativeY });
    await new Promise(r => setTimeout(r, 60 + Math.random() * 40));
    window.webContents.sendInputEvent({ type: 'mouseDown', x: nativeX, y: nativeY, button: 'left', clickCount: 1 });
    await new Promise(r => setTimeout(r, 45 + Math.random() * 35));
    window.webContents.sendInputEvent({ type: 'mouseUp', x: nativeX, y: nativeY, button: 'left', clickCount: 1 });
    return true;
}

async function clickVerifyUntilResolved(window, maxAttempts = 8) {
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        if (!window || window.isDestroyed()) return;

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
    if (!window || window.isDestroyed() || challengeCaptureInProgress || renderJobInFlight) return;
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
            await new Promise(r => setTimeout(r, delay));
            await sendNativeMouseClick(window, clickX, clickY);
            log("task", `🎯 Clic monstre ${i + 1}/${coords.length} [${c.cell}] à (${Math.round(clickX)}, ${Math.round(clickY)})`);
            delay = 400;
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
// MENU CONTEXTUEL (clic droit) - VERSION ROBUSTE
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
                        preload: PRELOAD_PATH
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
                        preload: PRELOAD_PATH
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
                        preload: PRELOAD_PATH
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
    if (!videoId) return true;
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
    if (!videoId) return;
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
const YOUTUBE_HOME = 'https://www.youtube.com/';
const MAX_TIME_IN_YOUTUBE = 180000;

function getDiamondForState() {
    if (automationPaused && isReCaptchaMode) return '🔴';
    if (automationPaused) return '💛';
    if (captchaDetected) return '🔴';
    return '🔷';
}

function updateMenu() {
    const profileName = instanceName;
    const diamond = getDiamondForState();
    let stateText = '';
    if (automationPaused && isReCaptchaMode) stateText = ' [reCAPTCHA]';
    else if (automationPaused) stateText = ' [PAUSE]';
    else if (captchaDetected) stateText = ' [CAPTCHA]';
    else stateText = ' [ACTIF]';

    const template = [
        { label: `${diamond} ${profileName} ${diamond}${stateText}`, enabled: false },
        { label: `IP principale: ${currentProxy ? currentProxy.ip : 'Direct'}`, enabled: false },
        { label: `IP YouTube: ${bProxies.length > 0 ? bProxies[0].ip : 'Direct'}`, enabled: false },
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
                { label: 'Capturer YouTube en 1280x720 (Ctrl+D)', accelerator: 'Ctrl+D', click: captureYoutubeAtFullResolution },
                { label: 'Changer de Proxy (Manuellement)', accelerator: 'Ctrl+P', click: () => rotateProxy(true) },
                { label: 'Afficher + Sauvegarder cookies Aviso (Ctrl+K)', accelerator: 'Ctrl+K', click: logAndSaveAvisoCookies },
                { type: 'separator' },
                {
                    label: 'Pause / Reprendre',
                    accelerator: 'Ctrl+Space',
                    click: () => {
                        if (automationPaused) {
                            automationPaused = false;
                            isReCaptchaMode = false;
                            captchaDetected = false;
                            resetAllBlockingFlags();
                            resetYoutubeTimeout();
                            if (youtubeWindow && !youtubeWindow.isDestroyed() && !captchaDetectionInterval) {
                                captchaDetectionInterval = setInterval(() => {
                                    if (!youtubeWindow || youtubeWindow.isDestroyed() || automationPaused || captchaDetected || isResolvingCaptcha) return;
                                    checkAndHandleCaptcha(youtubeWindow);
                                }, 5000);
                            }
                            log("success", "REPRISE via Ctrl+Space");
                            updateMenu();
                            startAutomation();
                        } else {
                            automationPaused = true;
                            if (youtubeWindow && !youtubeWindow.isDestroyed()) {
                                stopCaptchaSound(youtubeWindow);
                                youtubeWindow.flashFrame(false);
                                youtubeWindow.setOpacity(1.0);
                            }
                            if (captchaDetectionInterval) {
                                clearInterval(captchaDetectionInterval);
                                captchaDetectionInterval = null;
                            }
                            stopYoutubeVideoMonitor();
                            log("warning", "PAUSE via Ctrl+Space");
                            updateMenu();
                        }
                    }
                }
            ]
        }
    ];
    Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

// ------------------------------------------------------------------
// Proxy & Rotation (lié à proxy.txt)
// ------------------------------------------------------------------
async function loadProxyConfig() {
    try {
        aProxies = [];
        bProxies = [];
        if (!fs.existsSync(PROXY_PATH)) {
            log("warning", "proxy.txt introuvable → IP directe");
            await session.defaultSession.setProxy({ proxyRules: 'direct://' });
            updateMenu();
            return;
        }
        const content = await fsPromises.readFile(PROXY_PATH, 'utf8');
        const lines = content.split('\n')
            .map(l => l.trim())
            .filter(l => l.length > 0 && !l.startsWith('#') && !l.startsWith('//'));

        for (let line of lines) {
            let type = 'A';
            let cleaned = line;
            if (line.toUpperCase().startsWith('B-')) {
                type = 'B';
                cleaned = line.substring(2).trim();
            } else if (line.toUpperCase().startsWith('A-')) {
                cleaned = line.substring(2).trim();
            }
            let proxyObj = null;
            const parts = cleaned.split(':');
            if (parts.length === 4) {
                proxyObj = {
                    ip: parts[0].trim(),
                    port: parseInt(parts[1], 10),
                    username: parts[2].trim(),
                    password: parts[3].trim(),
                    fullLine: line,
                    type
                };
            } else if (cleaned.includes('@')) {
                const atIdx = cleaned.lastIndexOf('@');
                const auth = cleaned.substring(0, atIdx);
                const host = cleaned.substring(atIdx + 1);
                const colonAuthIdx = auth.indexOf(':');
                const colonHostIdx = host.lastIndexOf(':');
                if (colonAuthIdx > -1 && colonHostIdx > -1) {
                    proxyObj = {
                        ip: host.substring(0, colonHostIdx).trim(),
                        port: parseInt(host.substring(colonHostIdx + 1), 10),
                        username: auth.substring(0, colonAuthIdx).trim(),
                        password: auth.substring(colonAuthIdx + 1).trim(),
                        fullLine: line,
                        type
                    };
                }
            }
            if (proxyObj && !isNaN(proxyObj.port)) {
                if (type === 'B') bProxies.push(proxyObj);
                else aProxies.push(proxyObj);
            }
        }

        log("proxy", `Chargé depuis proxy.txt : ${aProxies.length} A- | ${bProxies.length} B-`);
        if (aProxies.length > 0) {
            await applyProxy(0);
        } else {
            await session.defaultSession.setProxy({ proxyRules: 'direct://' });
        }
        updateMenu();
    } catch (err) {
        log("error", `Erreur proxy.txt : ${err.message}`);
        await session.defaultSession.setProxy({ proxyRules: 'direct://' });
    }
}

async function applyProxy(index) {
    if (aProxies.length === 0) return;
    if (index >= aProxies.length) index = 0;
    currentProxyIndex = index;
    currentProxy = aProxies[index];
    log("proxy", `Proxy A- appliqué : ${currentProxy.ip}:${currentProxy.port}`);
    await session.defaultSession.setProxy({
        proxyRules: `http://${currentProxy.ip}:${currentProxy.port}`,
        proxyBypassRules: 'localhost'
    });
    updateMenu();
}

async function rotateProxy(reloadPage = true) {
    if (aProxies.length <= 1) return;
    currentProxyIndex = (currentProxyIndex + 1) % aProxies.length;
    consecutiveEmptyReloads = 0;
    await applyProxy(currentProxyIndex);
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
// Son CAPTCHA & Détection liée à captcha_detector_v2.js / captcha_detector.js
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
    log("captcha", "SORTIE DU MODE CAPTCHA - Retour normal");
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

    if (!captchaDetectionInterval && window && !window.isDestroyed() && !automationPaused) {
        captchaDetectionInterval = setInterval(() => {
            if (!window || window.isDestroyed() || automationPaused || captchaDetected || isResolvingCaptcha) return;
            checkAndHandleCaptcha(window);
        }, 5000);
    }
    updateMenu();
}

function resetYoutubeTimeout() {
    clearYoutubeForceTimeout();
    if (youtubeDirectWindow && !youtubeDirectWindow.isDestroyed()) {
        youtubeForceCloseTimeout = setTimeout(() => {
            if (isReCaptchaMode) return;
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
    if (automationPaused || isResolvingCaptcha || !window || window.isDestroyed()) return false;

    try {
        const windowTitle = window.getTitle();
        if (windowTitle.includes('youtube.com/watch') || windowTitle.includes('youtu.be/')) {
            if (!automationPaused) {
                log("captcha", `🔴 reCAPTCHA détecté via Titre → PAUSE pour résolution manuelle 🔴`);
                automationPaused = true;
                isReCaptchaMode = true;
                updateMenu();
                clearYoutubeForceTimeout();
            }
            return true;
        }

        const captchaStatus = await runDetectorScript(window);
        const currentUrl = window.webContents.getURL();

        if (currentUrl.includes('youtube.com/watch') || currentUrl.includes('youtu.be/')) {
            if (captchaDetected || isReCaptchaMode) {
                isReCaptchaMode = false;
                captchaDetected = false;
                automationPaused = false;
                resetYoutubeTimeout();
                if (window && !window.isDestroyed()) {
                    window.setFullScreen(false);
                    window.setAlwaysOnTop(false);
                    stopCaptchaSound(window);
                    window.flashFrame(false);
                }
                updateMenu();
                setTimeout(() => {
                    if (!automationPaused && !captchaDetected) startAutomation();
                }, 2000);
            }
            return false;
        }

        if (captchaStatus && captchaStatus.detected && !captchaDetected && !isResolvingCaptcha) {
            captchaDetected = true;
            const deviceName = instanceName;
            const sitekey = captchaStatus.sitekey;
            const url = captchaStatus.url || currentUrl;

            if (sitekey) {
                if (captchaStatus.type === 'reCAPTCHA') {
                    automationPaused = true;
                    isReCaptchaMode = true;
                    clearYoutubeForceTimeout();
                    updateMenu();
                    return true;
                } else if (captchaStatus.type === 'hCaptcha') {
                    isResolvingCaptcha = true;
                    const resolved = await captchaSolver.resolveCaptcha('hCaptcha', sitekey, url, deviceName, window);
                    isResolvingCaptcha = false;
                    captchaDetected = false;

                    if (window && !window.isDestroyed()) {
                        window.setFullScreen(false);
                        window.setAlwaysOnTop(false);
                        stopCaptchaSound(window);
                        window.flashFrame(false);
                        startTitleMonitoring(window);
                        if (!resolved && window !== mainWindow) {
                            window.reload();
                        }
                    }
                    updateMenu();
                    return true;
                }
            }
            return true;
        }

        return false;
    } catch {
        isResolvingCaptcha = false;
        return false;
    }
}

// ------------------------------------------------------------------
// Création fenêtres (liée à preload.js)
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
            preload: PRELOAD_PATH
        }
    });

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

    mainWindow.webContents.on('did-finish-load', async () => {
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
        lastLogTimestamp = Date.now();
        await logAndSaveAvisoCookies();
        if (delayAfterSuspiciousWindowClose) {
            setTimeout(() => {
                delayAfterSuspiciousWindowClose = false;
                startAutomation();
            }, 10000);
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
                    sandbox: true,
                    preload: PRELOAD_PATH
                }
            }
        };
    });

    app.on('browser-window-created', (event, window) => {
        if (window !== mainWindow) {
            youtubeWindow = window;
            youtubeWindowCreated = true;
            attachContextMenu(window);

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

            window.webContents.on('will-navigate', (e, url) => checkAndLogPotentialYoutubeLink(url, window));
            window.webContents.on('did-navigate', (e, url) => checkAndLogPotentialYoutubeLink(url, window));
            window.webContents.on('will-redirect', (e, oldUrl, newUrl, isMainFrame) => {
                if (isMainFrame) checkAndLogPotentialYoutubeLink(newUrl, window);
            });
            window.webContents.on('did-redirect', (e, oldUrl, newUrl, isMainFrame) => {
                if (isMainFrame) checkAndLogPotentialYoutubeLink(newUrl, window);
            });

            window.webContents.on('did-finish-load', () => {
                attachContextMenu(window);
                startTitleMonitoring(window);
                setTimeout(() => checkAndHandleCaptcha(window), 6000);
            });

            if (captchaDetectionInterval) clearInterval(captchaDetectionInterval);
            captchaDetectionInterval = setInterval(() => {
                if (!window || window.isDestroyed() || automationPaused || captchaDetected || isResolvingCaptcha) return;
                checkAndHandleCaptcha(window);
            }, 5000);

            window.on('closed', () => {
                stopTitleMonitoring();
                stopYoutubeVideoMonitor();
                const now = Date.now();
                if (waitingForVideoUnlock) return;
                if (now - lastTaskClickTime < 10000) {
                    if (checkSecondaryWindowsTimeout) clearTimeout(checkSecondaryWindowsTimeout);
                    checkSecondaryWindowsTimeout = setTimeout(() => {
                        const allWindows = BrowserWindow.getAllWindows();
                        if (allWindows.length === 1 && allWindows[0] === mainWindow) {
                            delayAfterSuspiciousWindowClose = true;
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

        window.webContents.sendInputEvent({ type: 'mouseMove', x: nativeX, y: nativeY });
        await new Promise(r => setTimeout(r, 70 + Math.random() * 50));
        window.webContents.sendInputEvent({ type: 'mouseDown', x: nativeX, y: nativeY, button: 'left', clickCount: 1 });
        await new Promise(r => setTimeout(r, 45 + Math.random() * 40));
        window.webContents.sendInputEvent({ type: 'mouseUp', x: nativeX, y: nativeY, button: 'left', clickCount: 1 });

        return { clicked: true, label: targetInfo.label, x: nativeX, y: nativeY };
    } catch {
        return { clicked: false };
    }
}

async function clickStartWatchingButton(window) {
    if (!window || window.isDestroyed()) return false;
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
                if (!isFullScreenFromTitle && !captchaDetected) {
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
            } else if (isFullScreenFromTitle && (!shouldBeFullScreen || captchaDetected)) {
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
        if (automationPaused || captchaDetected) return;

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
        if (!automationPaused && !captchaDetected && !waitingForVideoUnlock) startAutomation();
    }, getRandomDelay(1500, 3500));
}

function checkAndLogPotentialYoutubeLink(url, win) {
    if (!url) return;
    const finalUrl = cleanYoutubeUrl(url);
    if (!finalUrl || (!finalUrl.includes('youtube.com/watch') && !finalUrl.includes('youtu.be/'))) return;
    if (finalUrl === lastLoggedUrl) return;

    currentTaskTargetUrl = finalUrl;
    lastLoggedUrl = finalUrl;
    const videoId = extractVideoId(finalUrl);

    if (isReCaptchaMode) {
        isReCaptchaMode = false;
        captchaDetected = false;
        automationPaused = false;
        updateMenu();
        resetYoutubeTimeout();
    }

    if (captchaDetected) exitCaptchaMode(win);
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
    if (!videoId) {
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
            preload: PRELOAD_PATH
        }
    });

    youtubeDirectWindow.on('resize', () => scheduleYoutubeZoomUpdate(youtubeDirectWindow));
    attachContextMenu(youtubeDirectWindow);
    isNewYoutubeWindowOpen = true;

    if (!isReCaptchaMode) {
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
        if (currentTaskRequiredTime > 0) {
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
        return { hasMcBox: false, hasMcCard: false, hasMcCardReady: false, hasClaimNow: false, hasSuccess: false };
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

            return { hasMcBox, hasMcCard, hasMcCardReady, hasClaimNow, hasSuccess };
        })()
    `);
}

async function startAutomation() {
    if (automationRunning) return;
    automationRunning = true;

    lastLogTimestamp = Date.now();
    if (automationPaused || captchaDetected || delayAfterSuspiciousWindowClose || onlyYoutubeMode || waitingForVideoUnlock || isResolvingCaptcha) {
        automationRunning = false;
        return;
    }

    const canRun = await tryTakeActiveSlot();
    if (!canRun) {
        automationRunning = false;
        setTimeout(startAutomation, getRandomDelay(6000, 12000));
        return;
    }

    if (!mainWindow || mainWindow.isDestroyed() || mainWindow.webContents.isLoading()) {
        automationRunning = false;
        return;
    }

    try {
        const state = await detectOnlyFaucetPageState(mainWindow);
        const key = JSON.stringify(state);
        if (key !== lastOnlyFaucetStateKey) {
            lastOnlyFaucetStateKey = key;
            log("info", `OnlyFaucet → mc-box:${state.hasMcBox} | mc-card:${state.hasMcCard} (ready:${state.hasMcCardReady}) | claim:${state.hasClaimNow}`);
        }
        isInSensitiveState = state.hasMcCard;

        if (!state.hasMcCard) {
            lastCapturedChallengeKey = null;
        }

        if (state.hasMcCard && state.hasMcCardReady && !challengeCaptureInProgress && !renderJobInFlight) {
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
        } else if (state.hasMcBox && !state.hasMcCard && !taskClickInProgress && (Date.now() - lastTaskClickTime > 3500)) {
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
    if (!automationPaused && !captchaDetected) {
        setTimeout(startAutomation, getRandomDelay(1000, 2000));
    }
}

app.on('login', (event, webContents, request, authInfo, callback) => {
    if (currentProxy && authInfo.isProxy) {
        callback(currentProxy.username, currentProxy.password);
    }
});

app.on('will-quit', () => {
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
    await loadProxyConfig();
    await loadWaitDelay();
    await createWindow();

    startInactivityWatcher();
});