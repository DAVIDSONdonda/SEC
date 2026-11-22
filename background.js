const NOTIF_ICON_DATAURL =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAYAAAAf8/9hAAAAJUlEQVR42mNkYPhfz0AEYBxVSF+FjAxkKmQkV+H/////00chAG3bC+kAAAAABJRU5ErkJggg==';

const DEFAULT_GEMINI_PROMPT = `On va faire de jouer, je vais te donner une image puis analyse cette image.

STRUCTURE DE L'IMAGE :
- En haut à gauche : une case contenant l'IMAGE DE RÉFÉRENCE.
- En haut à droite : une case contenant le TEXTE (les instructions).
- Au milieu : la SCÈNE ORIGINALE à analyser.
- En bas : une copie identique de la scène avec une grille de lignes rouges.
La grille du bas contient exactement 23 colonnes et 14 rangées. Chaque case contient une petite étiquette bleue au format LettreColonneNuméroRangée, par exemple A1, B1 ou W14. Utilise directement ces étiquettes bleues pour localiser le centre de chaque monstre dans la scène originale. Ne calcule pas une grille virtuelle et ne devine pas les coordonnées. La scène originale et la copie quadrillée ont exactement la même taille et le même alignement.

Les colonnes sont identifiées de A à W (A=1, W=23) et les rangées vont de 1 à 14 (1 en haut, 14 en bas).

FORMAT STRICT DE RÉPONSE (sans texte, sans markdown, sans explication) :
LettreColonne;NuméroRangée
LettreColonne;NuméroRangée

Exemple de réponse valide :
C;5
W;14`;

function notify(id, title, message, priority = 0) {
  chrome.notifications.create(id, {
    type: 'basic',
    iconUrl: NOTIF_ICON_DATAURL,
    title,
    message,
    priority,
    requireInteraction: false
  });
}

function notifyCaptureDone(count, title) {
  notify('capture-done', 'Capture archivée', `${count} image(s) téléchargée(s).\nTexte : ${title ?? '—'}`, 0);
}

function notifyCaptureError(reason) {
  notify('capture-error', 'Échec de capture', reason, 2);
}

function sendPageStatus(tabId, message, type = 'info') {
  if (tabId == null) return;
  chrome.tabs.sendMessage(tabId, { type: 'captureStatus', message, statusType: type }, () => {
    void chrome.runtime.lastError;
  });
}

async function blobToDataUrl(blob) {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return `data:${blob.type || 'application/octet-stream'};base64,${btoa(binary)}`;
}

function downloadDataUrl(dataUrl, filename) {
  return new Promise((resolve, reject) => {
    chrome.downloads.download(
      {
        url: dataUrl,
        filename: `captures/${filename}`,
        saveAs: false,
        conflictAction: 'uniquify'
      },
      (downloadId) => {
        const error = chrome.runtime.lastError;
        if (error) reject(new Error(`${filename}: ${error.message}`));
        else if (downloadId === undefined) reject(new Error(`${filename}: identifiant de téléchargement absent`));
        else resolve(downloadId);
      }
    );
  });
}

async function downloadBlob(blob, filename) {
  const dataUrl = await blobToDataUrl(blob);
  return downloadDataUrl(dataUrl, filename);
}

function getLocalSettings() {
  return new Promise((resolve) => {
    chrome.storage.local.get({
      geminiEnabled: true,
      geminiApiKey: '',
      geminiModel: 'gemini-3.5-flash-lite',
      extensionActive: true,
      downloadImages: true,
      useRenderServer: false,
      renderApiUrl: 'https://only-faucet.onrender.com',
      useLocalServer: false,
      localApiUrl: 'http://127.0.0.1:3000'
    }, (values) => {
      resolve({
        geminiEnabled: values.geminiEnabled,
        geminiApiKey: values.geminiApiKey,
        geminiModel: values.geminiModel,
        extensionActive: values.extensionActive,
        downloadImages: values.downloadImages,
        useRenderServer: values.useRenderServer,
        renderApiUrl: values.renderApiUrl,
        useLocalServer: values.useLocalServer,
        localApiUrl: values.localApiUrl,
        geminiPrompt: DEFAULT_GEMINI_PROMPT
      });
    });
  });
}

// Convertit une lettre de colonne (ex: 'A' -> 0, 'Z' -> 25, 'AA' -> 26, 'AN' -> 39)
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
          coords.push({ x, y });
        }
      }
    }
  }
  return coords;
}

async function createSceneWithPoints(bitmap, stage, stageWidth, stageHeight, coords, timestamp) {
  const sceneCanvas = new OffscreenCanvas(stageWidth, stageHeight);
  const ctx = sceneCanvas.getContext('2d');

  ctx.drawImage(
    bitmap,
    Math.round(stage.x * stage.dpr), Math.round(stage.y * stage.dpr), stageWidth, stageHeight,
    0, 0, stageWidth, stageHeight
  );

  ctx.fillStyle = '#ff0000';
  ctx.strokeStyle = '#ffffff';
  ctx.lineWidth = 3;
  ctx.font = 'bold 14px Arial, sans-serif';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';

  coords.forEach((coord, index) => {
    const { x, y } = coord;
    if (x < 0 || x > stageWidth || y < 0 || y > stageHeight) return;

    ctx.beginPath();
    ctx.arc(x, y, 9, 0, 2 * Math.PI);
    ctx.fill();
    ctx.stroke();

    ctx.fillStyle = '#ffffff';
    ctx.fillText(`${index + 1}`, x, y - 1);
    ctx.fillStyle = '#ff0000';
  });

  const sceneBlob = await sceneCanvas.convertToBlob({ type: 'image/png' });
  await downloadBlob(sceneBlob, `capture-${timestamp}-scene-points.png`);
  return sceneBlob;
}

async function processAnswerAndExecute(rawAnswer, timestamp, tabId, bitmap, stage, stageWidth, stageHeight, settings) {
  let answer = rawAnswer.trim();
  answer = answer.replace(/```[a-z]*\n?/gi, '').replace(/```/g, '').trim();

  const coords = parseGridCoordinates(answer, stageWidth, stageHeight, 23, 14);

  if (coords.length === 0) {
    throw new Error(`Aucune coordonnée valide trouvée : ${answer.slice(0, 50)}`);
  }

  if (settings.downloadImages) {
    const reportText = `Réponse brute :\n${answer}\n\nCoordonnées (Pixels) :\n${coords.map(c => `${c.x};${c.y}`).join('\n')}`;
    const report = new Blob([reportText], { type: 'text/plain;charset=utf-8' });
    await downloadBlob(report, `capture-${timestamp}-gemini.txt`);

    await createSceneWithPoints(bitmap, stage, stageWidth, stageHeight, coords, timestamp);
    notifyCaptureDone(1, 'Capture archivée');
  }

  const clickCoords = coords.map(c => ({
    x: stage.x + (c.x / stage.dpr),
    y: stage.y + (c.y / stage.dpr)
  }));

  chrome.tabs.sendMessage(tabId, {
    type: 'clickMonsters',
    coords: clickCoords
  }, () => {
    void chrome.runtime.lastError;
  });

  notify('capture-gemini', 'Analyse terminée', 'Clic automatique en cours...');
  sendPageStatus(tabId, `Analyse terminée : ${coords.length} élément(s). Clic en cours...`, 'success');
}

// Analyse via un serveur distant (Local ou Render)
async function analyzeWithRemoteServer(blob, timestamp, tabId, bitmap, stage, stageWidth, stageHeight, settings, serverUrl, serverName) {
  sendPageStatus(tabId, `Envoi de l’image au serveur ${serverName}…`, 'loading');

  const dataUrl = await blobToDataUrl(blob);
  const baseUrl = serverUrl.replace(/\/$/, '');

  const analyzeRes = await fetch(`${baseUrl}/api/analyze`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      prompt: settings.geminiPrompt,
      imageDataUrl: dataUrl
    })
  });

  const analyzeResult = await analyzeRes.json();
  if (!analyzeRes.ok || !analyzeResult?.id) {
    throw new Error(analyzeResult?.error || `Erreur HTTP ${analyzeRes.status} lors de l'envoi au serveur ${serverName}.`);
  }

  const jobId = analyzeResult.id;
  sendPageStatus(tabId, `Tâche envoyée au serveur ${serverName} (${jobId}). En attente…`, 'loading');

  const timeoutMs = 300000; // 5 min max
  const intervalMs = 3000;  // Polling toutes les 3s
  const startTime = Date.now();

  let answer = null;
  while (Date.now() - startTime < timeoutMs) {
    await new Promise(r => setTimeout(r, intervalMs));

    const statusRes = await fetch(`${baseUrl}/api/status/${encodeURIComponent(jobId)}`, {
      method: 'GET',
      headers: { 'Accept': 'application/json' }
    });

    if (!statusRes.ok) continue;

    const statusData = await statusRes.json();
    const state = statusData?.status;

    if (state === 'done') {
      answer = statusData?.response;
      break;
    } else if (state === 'error') {
      throw new Error(statusData?.error || `Le serveur ${serverName} a signalé une erreur.`);
    }
  }

  if (!answer) {
    throw new Error(`Délai d’attente dépassé (timeout) pour la tâche sur le serveur ${serverName}.`);
  }

  await processAnswerAndExecute(answer, timestamp, tabId, bitmap, stage, stageWidth, stageHeight, settings);
}

// Analyse directe par l'API Gemini
async function analyzeWithDirectGemini(blob, timestamp, tabId, bitmap, stage, stageWidth, stageHeight, settings) {
  if (!settings.geminiApiKey) {
    sendPageStatus(tabId, 'Clé API Gemini non configurée.', 'error');
    return;
  }

  sendPageStatus(tabId, 'Envoi de l’image à Gemini…', 'loading');

  const dataUrl = await blobToDataUrl(blob);
  const base64Data = dataUrl.split(',')[1];
  const mimeType = dataUrl.split(';')[0].split(':')[1];

  const response = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${settings.geminiModel}:generateContent?key=${settings.geminiApiKey}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      systemInstruction: {
        parts: [{ text: "Tu es un assistant de vision. Tu réponds UNIQUEMENT avec les coordonnées demandées, au format demandé, sans aucun autre texte." }]
      },
      contents: [
        {
          role: 'user',
          parts: [
            { text: settings.geminiPrompt },
            { inline_data: { mime_type: mimeType, data: base64Data } }
          ]
        }
      ],
      generationConfig: {
        temperature: 0.0,
        maxOutputTokens: 500
      }
    })
  });
  
  const result = await response.json();
  if (!response.ok) {
    throw new Error(result?.error?.message || `API Gemini HTTP ${response.status}`);
  }
  
  let answer = result?.candidates?.[0]?.content?.parts?.[0]?.text?.trim();
  if (!answer) throw new Error('Réponse Gemini vide.');

  await processAnswerAndExecute(answer, timestamp, tabId, bitmap, stage, stageWidth, stageHeight, settings);
}

async function analyzeCompositeWithGemini(blob, timestamp, tabId, bitmap, stage, stageWidth, stageHeight) {
  const settings = await getLocalSettings();
  if (!settings.extensionActive) return;
  if (!settings.geminiEnabled) return;

  try {
    if (settings.useLocalServer) {
      await analyzeWithRemoteServer(blob, timestamp, tabId, bitmap, stage, stageWidth, stageHeight, settings, settings.localApiUrl, 'Local');
    } else if (settings.useRenderServer) {
      await analyzeWithRemoteServer(blob, timestamp, tabId, bitmap, stage, stageWidth, stageHeight, settings, settings.renderApiUrl, 'Render');
    } else {
      await analyzeWithDirectGemini(blob, timestamp, tabId, bitmap, stage, stageWidth, stageHeight, settings);
    }
  } catch (analysisError) {
    console.error('[Auto Click] Erreur d’analyse :', analysisError);
    notifyCaptureError(`Analyse échouée : ${analysisError.message}`);
    sendPageStatus(tabId, `Erreur d'analyse : ${analysisError.message}`, 'error');
  }
}

function drawPromptText(ctx, title, subtitle, x, width, headerHeight) {
  const padding = 14;
  const maxWidth = Math.max(80, width - padding * 2);
  let y = 28;

  ctx.fillStyle = '#000000';
  ctx.fillRect(x, 0, width, headerHeight);
  ctx.textAlign = 'left';
  ctx.textBaseline = 'alphabetic';
  ctx.fillStyle = '#ffffff';
  ctx.font = '700 18px Arial, sans-serif';

  const drawLines = (text, lineHeight) => {
    const words = String(text || '').replace(/\s+/g, ' ').trim().split(' ');
    let line = '';
    for (const word of words) {
      const candidate = line ? `${line} ${word}` : word;
      if (ctx.measureText(candidate).width > maxWidth && line) {
        ctx.fillText(line, x + padding, y);
        y += lineHeight;
        line = word;
      } else {
        line = candidate;
      }
    }
    if (line) {
      ctx.fillText(line, x + padding, y);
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
}

async function dispatchTrustedClick(tabId, point) {
  const target = { tabId };
  let attached = false;
  const debuggerApi = globalThis.chrome?.debugger ?? globalThis.browser?.debugger;

  if (!debuggerApi?.attach || !debuggerApi?.sendCommand) {
    return { ok: false, trustedInput: false, error: 'API debugger indisponible.' };
  }

  try {
    await debuggerApi.attach(target, '1.3');
    attached = true;

    await debuggerApi.sendCommand(target, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x: point.x, y: point.y, button: 'none', clickCount: 0 });
    await debuggerApi.sendCommand(target, 'Input.dispatchMouseEvent', { type: 'mousePressed', x: point.x, y: point.y, button: 'left', buttons: 1, clickCount: 1 });
    await debuggerApi.sendCommand(target, 'Input.dispatchMouseEvent', { type: 'mouseReleased', x: point.x, y: point.y, button: 'left', buttons: 0, clickCount: 1 });

    return { ok: true, trustedInput: true, point };
  } catch (error) {
    return { ok: false, trustedInput: false, error: error.message };
  } finally {
    if (attached) {
      try { await debuggerApi.detach(target); } catch (_) {}
    }
  }
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg.type === 'trustedClick') {
    const tabId = sender.tab?.id;
    if (tabId == null) {
      sendResponse({ ok: false, error: 'Onglet source introuvable.' });
      return;
    }
    dispatchTrustedClick(tabId, msg.point).then(sendResponse);
    return true;
  }

  if (msg.type === 'captureError') {
    notifyCaptureError(msg.reason);
    return;
  }

  if (msg.type !== 'captureCards') return;

  const tabId = sender.tab.id;
  const windowId = sender.tab.windowId;

  chrome.tabs.update(tabId, { active: true }, () => {
    chrome.windows.update(windowId, { focused: true }, () => {
      setTimeout(() => {
        chrome.tabs.captureVisibleTab(windowId, { format: 'png' }, async (dataUrl) => {
          if (chrome.runtime.lastError) {
            const reason = `Capture échouée : ${chrome.runtime.lastError.message}`;
            notifyCaptureError(reason);
            sendPageStatus(tabId, reason, 'error');
            return;
          }

          try {
            const blob = await fetch(dataUrl).then((r) => r.blob());
            const bitmap = await createImageBitmap(blob);
            const timestamp = msg.timestamp ?? Date.now();
            const ref = msg.rects.ref;
            const stage = msg.rects.stage;
            if (!ref || !stage) throw new Error('Zones introuvables.');

            const refWidth = Math.round(ref.width * ref.dpr);
            const refHeight = Math.round(ref.height * ref.dpr);
            const stageWidth = Math.round(stage.width * stage.dpr);
            const stageHeight = Math.round(stage.height * stage.dpr);
            
            if (refWidth <= 0 || refHeight <= 0 || stageWidth <= 0 || stageHeight <= 0) {
              throw new Error('Dimensions invalides.');
            }

            const promptWidth = 280;
            const compositeWidth = Math.max(stageWidth, refWidth + promptWidth);
            const headerHeight = Math.max(refHeight, 120);
            const compositeHeight = headerHeight + stageHeight * 2;
            const composite = new OffscreenCanvas(compositeWidth, compositeHeight);
            const compositeCtx = composite.getContext('2d');
            
            compositeCtx.fillStyle = '#000000';
            compositeCtx.fillRect(0, 0, compositeWidth, compositeHeight);
            
            drawPromptText(compositeCtx, msg.title, msg.subtitle, refWidth, compositeWidth - refWidth, headerHeight);
            
            // Convertir les deux zones capturées en noir et blanc.
            compositeCtx.filter = 'grayscale(100%)';
            compositeCtx.drawImage(
              bitmap,
              Math.round(ref.x * ref.dpr), Math.round(ref.y * ref.dpr), refWidth, refHeight,
              0, 0, refWidth, refHeight
            );
            // Scène originale au milieu.
            compositeCtx.drawImage(
              bitmap,
              Math.round(stage.x * stage.dpr), Math.round(stage.y * stage.dpr), stageWidth, stageHeight,
              0, headerHeight, stageWidth, stageHeight
            );

            // Copie identique de la scène en bas, destinée à recevoir la grille.
            const gridY = headerHeight + stageHeight;
            compositeCtx.drawImage(
              bitmap,
              Math.round(stage.x * stage.dpr), Math.round(stage.y * stage.dpr), stageWidth, stageHeight,
              0, gridY, stageWidth, stageHeight
            );
            compositeCtx.filter = 'none';

            // Grille réelle de 23 colonnes et 14 rangées, avec lignes rouges.
            compositeCtx.strokeStyle = '#ff0000';
            compositeCtx.lineWidth = 1;
            compositeCtx.beginPath();
            for (let col = 1; col < 23; col++) {
              const x = Math.round((col * stageWidth) / 23) + 0.5;
              compositeCtx.moveTo(x, gridY);
              compositeCtx.lineTo(x, gridY + stageHeight);
            }
            for (let row = 1; row < 14; row++) {
              const y = Math.round(gridY + (row * stageHeight) / 14) + 0.5;
              compositeCtx.moveTo(0, y);
              compositeCtx.lineTo(stageWidth, y);
            }
            compositeCtx.stroke();

            // Petite étiquette bleue dans chaque case : A1, B1, ..., W14.
            compositeCtx.fillStyle = '#0066FF';
            compositeCtx.font = 'bold 10px Arial, sans-serif';
            compositeCtx.textAlign = 'left';
            compositeCtx.textBaseline = 'top';
            const cellWidth = stageWidth / 23;
            const cellHeight = stageHeight / 14;
            for (let row = 0; row < 14; row++) {
              for (let col = 0; col < 23; col++) {
                const columnLabel = String.fromCharCode('A'.charCodeAt(0) + col);
                const x = Math.round(col * cellWidth) + 3;
                const y = Math.round(gridY + row * cellHeight) + 2;
                compositeCtx.fillStyle = '#0066FF';
                compositeCtx.fillText(columnLabel, x, y);
                const letterWidth = compositeCtx.measureText(columnLabel).width;
                compositeCtx.fillStyle = '#0080FF';
                compositeCtx.fillText(`${row + 1}`, x + letterWidth, y);
              }
            }

            const compositeBlob = await composite.convertToBlob({ type: 'image/png' });
            
            const settings = await getLocalSettings();
            if (settings.downloadImages) {
              await downloadBlob(compositeBlob, `capture-${timestamp}-composite.png`);
            }
            
            await analyzeCompositeWithGemini(
              compositeBlob, 
              timestamp, 
              tabId,
              bitmap, 
              stage, 
              stageWidth, 
              stageHeight
            );
          } catch (err) {
            console.error('[Auto Click] Erreur :', err);
            const reason = `Téléchargement impossible : ${err.message}`;
            notifyCaptureError(reason);
            sendPageStatus(tabId, reason, 'error');
          }
        });
      }, 150);
    });
  });
});
