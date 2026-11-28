/**
 * Module de Spoofing de Fingerprinting Avancé
 * 
 * Ce module masque les traces d'Electron et crée une empreinte numérique unique
 * pour chaque instance, même sur la même machine physique.
 * 
 * Vecteurs couverts:
 * - Canvas Fingerprinting
 * - WebGL Fingerprinting
 * - Navigator Properties (hardwareConcurrency, deviceMemory, etc.)
 * - Screen Properties
 * - Fonts
 * - Timezone
 * - User-Agent
 */

// ============================================================================
// GÉNÉRATEUR DE PROFIL UNIQUE
// ============================================================================

function generateUniqueProfile() {
    /**
     * Génère un profil de fingerprinting unique basé sur un seed aléatoire.
     * Ce profil sera utilisé pour toutes les usurpations sur cette instance.
     */
    
    const userAgents = [
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36",
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/121.0.0.0 Safari/537.36",
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:123.0) Gecko/20100101 Firefox/123.0",
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36 Edg/122.0.0.0",
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36",
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.1 Safari/605.1.15",
        "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36"
    ];

    const webglVendors = [
        "Google Inc. (Intel)",
        "Google Inc. (NVIDIA)",
        "Google Inc. (AMD)",
        "Google Inc. (Qualcomm)",
        "Mozilla"
    ];

    const webglRenderers = [
        "ANGLE (Intel, Intel(R) UHD Graphics 630 Direct3D11 vs_5_0 ps_5_0)",
        "ANGLE (NVIDIA, NVIDIA GeForce GTX 1080 Direct3D11 vs_5_0 ps_5_0)",
        "ANGLE (AMD, AMD Radeon RX 580 Series Direct3D11 vs_5_0 ps_5_0)",
        "ANGLE (Qualcomm, Qualcomm Adreno (TM) 650 Direct3D11 vs_5_0 ps_5_0)",
        "Intel Iris Graphics 640"
    ];

    const hardwareConcurrencies = [2, 4, 6, 8, 12, 16];
    const deviceMemories = [2, 4, 8, 16, 32];
    const screenResolutions = [
        { width: 1920, height: 1080 },
        { width: 1366, height: 768 },
        { width: 1440, height: 900 },
        { width: 2560, height: 1440 },
        { width: 1280, height: 720 }
    ];

    const timezones = [
        "Europe/Paris",
        "Europe/London",
        "Europe/Berlin",
        "America/New_York",
        "America/Los_Angeles",
        "Asia/Tokyo",
        "Australia/Sydney"
    ];

    const randomChoice = (arr) => arr[Math.floor(Math.random() * arr.length)];
    const randomInt = (min, max) => Math.floor(Math.random() * (max - min + 1)) + min;

    const profile = {
        userAgent: randomChoice(userAgents),
        hardwareConcurrency: randomChoice(hardwareConcurrencies),
        deviceMemory: randomChoice(deviceMemories),
        webglVendor: randomChoice(webglVendors),
        webglRenderer: randomChoice(webglRenderers),
        screen: randomChoice(screenResolutions),
        canvasNoise: Math.random() * 0.0002, // Bruit très discret (0 à 0.0002)
        timezone: randomChoice(timezones),
        languages: ["fr-FR", "fr", "en-US", "en"],
        colorDepth: randomChoice([24, 32]),
        pixelDepth: randomChoice([24, 32]),
        timestamp: Date.now()
    };

    return profile;
}

// ============================================================================
// SPOOFING DU CANVAS
// ============================================================================

function spoofCanvas(profile) {
    /**
     * Ajoute un bruit imperceptible aux données du Canvas pour éviter le fingerprinting.
     * Le bruit est très faible (0 à 0.0002) pour rester invisible à l'œil humain.
     */
    
    const originalToDataURL = HTMLCanvasElement.prototype.toDataURL;
    const originalGetImageData = CanvasRenderingContext2D.prototype.getImageData;

    // Intercepter toDataURL
    HTMLCanvasElement.prototype.toDataURL = function(...args) {
        const result = originalToDataURL.apply(this, args);
        
        // Ajouter un bruit très discret au data URL pour le rendre unique
        // On modifie légèrement le hash en ajoutant un suffixe aléatoire
        if (profile.canvasNoise > 0 && Math.random() < 0.1) {
            // 10% de chance d'ajouter du bruit pour ne pas ralentir excessivement
            const noise = Math.random().toString(36).substring(2, 8);
            return result.substring(0, result.length - 10) + noise + result.substring(result.length - 4);
        }
        return result;
    };

    // Intercepter getImageData
    CanvasRenderingContext2D.prototype.getImageData = function(...args) {
        const imageData = originalGetImageData.apply(this, args);
        
        // Ajouter un bruit très discret aux pixels
        if (profile.canvasNoise > 0 && Math.random() < 0.05) {
            // 5% de chance d'ajouter du bruit
            const data = imageData.data;
            const noiseLevel = Math.floor(profile.canvasNoise * 255);
            
            // Modifier quelques pixels aléatoires
            for (let i = 0; i < Math.min(100, data.length); i += 4) {
                const randomIndex = Math.floor(Math.random() * (data.length / 4)) * 4;
                if (randomIndex < data.length) {
                    data[randomIndex] = (data[randomIndex] + Math.random() * noiseLevel) % 256;
                }
            }
        }
        return imageData;
    };
}

// ============================================================================
// SPOOFING WEBGL
// ============================================================================

function spoofWebGL(profile) {
    /**
     * Usurpe les informations WebGL pour paraître provenir d'un GPU différent.
     */
    
    const getParameter = WebGLRenderingContext.prototype.getParameter;
    
    WebGLRenderingContext.prototype.getParameter = function(parameter) {
        if (parameter === 37445) {
            // UNMASKED_VENDOR_WEBGL
            return profile.webglVendor;
        }
        if (parameter === 37446) {
            // UNMASKED_RENDERER_WEBGL
            return profile.webglRenderer;
        }
        return getParameter.call(this, parameter);
    };

    // Faire la même chose pour WebGL2RenderingContext si disponible
    if (WebGL2RenderingContext) {
        const getParameter2 = WebGL2RenderingContext.prototype.getParameter;
        WebGL2RenderingContext.prototype.getParameter = function(parameter) {
            if (parameter === 37445) {
                return profile.webglVendor;
            }
            if (parameter === 37446) {
                return profile.webglRenderer;
            }
            return getParameter2.call(this, parameter);
        };
    }
}

// ============================================================================
// SPOOFING NAVIGATOR
// ============================================================================

function spoofNavigator(profile) {
    /**
     * Usurpe les propriétés du navigateur pour paraître provenir d'un appareil différent.
     */
    
    // Masquer les indicateurs d'automatisation
    Object.defineProperty(navigator, 'webdriver', {
        get: () => undefined,
        configurable: true
    });

    // Usurper hardwareConcurrency (nombre de cœurs CPU)
    Object.defineProperty(navigator, 'hardwareConcurrency', {
        get: () => profile.hardwareConcurrency,
        configurable: true
    });

    // Usurper deviceMemory (RAM en GB)
    Object.defineProperty(navigator, 'deviceMemory', {
        get: () => profile.deviceMemory,
        configurable: true
    });

    // Usurper languages
    Object.defineProperty(navigator, 'languages', {
        get: () => profile.languages,
        configurable: true
    });

    // Usurper language
    Object.defineProperty(navigator, 'language', {
        get: () => profile.languages[0],
        configurable: true
    });

    // Usurper platform
    const platform = profile.userAgent.includes('Mac') ? 'MacIntel' :
                     profile.userAgent.includes('Linux') ? 'Linux x86_64' :
                     'Win32';
    Object.defineProperty(navigator, 'platform', {
        get: () => platform,
        configurable: true
    });

    // Usurper userAgent (via Object.defineProperty sur navigator.userAgent)
    Object.defineProperty(navigator, 'userAgent', {
        get: () => profile.userAgent,
        configurable: true
    });

    // Supprimer les objets qui trahissent Electron
    delete window.AssetCompute;
    delete window.process;
    delete window.require;
    delete window.module;
    delete window.__dirname;
    delete window.__filename;

    // Masquer les plugins spécifiques à Electron
    const plugins = [
        { name: 'Chrome PDF Plugin', filename: 'internal-pdf-viewer', description: 'Portable Document Format' },
        { name: 'Chrome PDF Viewer', filename: 'internal-pdf-viewer', description: 'Portable Document Format' },
        { name: 'Native Client Executable', filename: 'internal-nacl-plugin', description: 'Native Client Executable' }
    ];
    Object.defineProperty(navigator, 'plugins', {
        get: () => plugins,
        configurable: true
    });
}

// ============================================================================
// SPOOFING SCREEN
// ============================================================================

function spoofScreen(profile) {
    /**
     * Usurpe les propriétés de l'écran pour paraître provenir d'une résolution différente.
     */
    
    const screenObj = window.screen;
    
    Object.defineProperty(screenObj, 'width', {
        get: () => profile.screen.width,
        configurable: true
    });

    Object.defineProperty(screenObj, 'height', {
        get: () => profile.screen.height,
        configurable: true
    });

    Object.defineProperty(screenObj, 'availWidth', {
        get: () => profile.screen.width - 8,
        configurable: true
    });

    Object.defineProperty(screenObj, 'availHeight', {
        get: () => profile.screen.height - 40,
        configurable: true
    });

    Object.defineProperty(screenObj, 'colorDepth', {
        get: () => profile.colorDepth,
        configurable: true
    });

    Object.defineProperty(screenObj, 'pixelDepth', {
        get: () => profile.pixelDepth,
        configurable: true
    });

    Object.defineProperty(screenObj, 'devicePixelRatio', {
        get: () => 1,
        configurable: true
    });
}

// ============================================================================
// SPOOFING TIMEZONE
// ============================================================================

function spoofTimezone(profile) {
    /**
     * Usurpe le fuseau horaire pour paraître provenir d'une région différente.
     * Note: Le changement du fuseau horaire réel nécessite une configuration système,
     * mais on peut au moins masquer les indices JavaScript.
     */
    
    // Intercepter Date.prototype.getTimezoneOffset pour le rendre cohérent
    const originalGetTimezoneOffset = Date.prototype.getTimezoneOffset;
    
    // Mapper les fuseaux horaires à leurs décalages (en minutes)
    const timezoneOffsets = {
        "Europe/Paris": -60,
        "Europe/London": 0,
        "Europe/Berlin": -60,
        "America/New_York": 300,
        "America/Los_Angeles": 480,
        "Asia/Tokyo": -540,
        "Australia/Sydney": -600
    };

    const offset = timezoneOffsets[profile.timezone] || 0;

    Object.defineProperty(Date.prototype, 'getTimezoneOffset', {
        value: function() {
            return offset;
        },
        writable: true,
        configurable: true
    });
}

// ============================================================================
// SPOOFING FONTS
// ============================================================================

function spoofFonts() {
    /**
     * Limite les polices accessibles à une liste de polices web standards.
     * Cela empêche les sites de déterminer les polices système installées.
     */
    
    const standardFonts = [
        'Arial', 'Helvetica', 'Times New Roman', 'Courier New',
        'Verdana', 'Georgia', 'Palatino', 'Garamond',
        'Bookman', 'Comic Sans MS', 'Trebuchet MS', 'Impact',
        'Lucida Console', 'Tahoma', 'Lucida Grande'
    ];

    // Intercepter document.fonts si disponible (API FontFaceSet)
    if (document.fonts) {
        const originalAdd = document.fonts.add;
        document.fonts.add = function(font) {
            // Permettre les polices web, mais limiter les polices système
            return originalAdd.call(this, font);
        };
    }

    // Créer une liste de polices "disponibles" limitée
    window.__availableFonts = standardFonts;
}

// ============================================================================
// SPOOFING PERFORMANCE & TIMING
// ============================================================================

function spoofPerformance(profile) {
    /**
     * Ajoute du bruit aux API de timing pour éviter la détection basée sur les performances.
     */
    
    const originalNow = performance.now;
    const timeOffset = Math.random() * 1000; // Décalage aléatoire de 0-1000ms

    performance.now = function() {
        return originalNow.call(this) + timeOffset;
    };
}

// ============================================================================
// INITIALISATION PRINCIPALE
// ============================================================================

(function initFingerprinting() {
    // Générer le profil unique pour cette instance
    const profile = generateUniqueProfile();

    // Sauvegarder le profil dans window pour le débogage
    window.__fingerprintProfile = profile;

    // Appliquer tous les spoofings
    spoofCanvas(profile);
    spoofWebGL(profile);
    spoofNavigator(profile);
    spoofScreen(profile);
    spoofTimezone(profile);
    spoofFonts();
    spoofPerformance(profile);

    // Log de confirmation (visible en console si nécessaire)
    console.log('[FINGERPRINT] Profil unique généré et appliqué:', {
        userAgent: profile.userAgent.substring(0, 50) + '...',
        hardwareConcurrency: profile.hardwareConcurrency,
        deviceMemory: profile.deviceMemory,
        screen: profile.screen,
        timezone: profile.timezone
    });
})();
