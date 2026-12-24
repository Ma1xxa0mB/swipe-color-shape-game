// src/core.js
// Briques de base : hasard à graine, sauvegarde, dates.

// Le hasard du GAMEPLAY passe par Rng (jamais Math.random) : une graine donnée
// rejoue la même partie, c'est ce qui rend le défi du jour identique pour tous.
// Un flux par usage : les formes ne dépendent pas de l'instant où un mur a bougé.
const Rng = {
  baseSeed: 1,
  stateByStream: {},

  seed(value) {
    this.baseSeed = value >>> 0;
    this.stateByStream = {};
  },

  seedRandomly() {
    this.seed(Math.floor(Math.random() * 4294967295));
  },

  // mulberry32. Flux utilisés : "shapes", "walls", "rules".
  next(stream) {
    const previous = this.stateByStream[stream] ?? this.hash(this.baseSeed, stream);
    const state = (previous + 0x6d2b79f5) >>> 0;
    this.stateByStream[stream] = state;
    let t = Math.imul(state ^ (state >>> 15), state | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  },

  // Nombre fixe dérivé de plusieurs valeurs, sans toucher aux flux.
  hash(...values) {
    let h = 2166136261;
    for (const character of values.join("|")) {
      h ^= character.charCodeAt(0);
      h = Math.imul(h, 16777619);
    }
    h ^= h >>> 16;
    h = Math.imul(h, 2246822507);
    return (h ^ (h >>> 13)) >>> 0;
  }
};

Rng.seedRandomly();

const Days = {
  // Jour local « 2026-12-24 »
  key(date = new Date()) {
    const month = String(date.getMonth() + 1).padStart(2, "0");
    const day = String(date.getDate()).padStart(2, "0");
    return `${date.getFullYear()}-${month}-${day}`;
  },

  // Rang du jour depuis le 1er décembre 2026 : numéro du défi affiché.
  number(key) {
    const [year, month, day] = key.split("-").map(Number);
    return Math.round((Date.UTC(year, month - 1, day) - Date.UTC(2026, 11, 1)) / 86400000) + 1;
  },

  // Les 7 jours de la semaine en cours, du lundi au dimanche.
  week(key) {
    const [year, month, day] = key.split("-").map(Number);
    const weekday = (new Date(year, month - 1, day).getDay() + 6) % 7;
    return Array.from({ length: 7 }, (_, index) => this.key(new Date(year, month - 1, day - weekday + index)));
  },

  msUntilTomorrow(now = new Date()) {
    return new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1) - now;
  },

  areConsecutive(previousKey, nextKey) {
    return Boolean(previousKey) && this.number(nextKey) - this.number(previousKey) === 1;
  }
};

// Sauvegarde unique, versionnée. localStorage peut être bloqué (navigation privée,
// iframe avec cookies tiers refusés) : la partie continue alors en mémoire.
const Save = {
  KEY: "neonSwipe.save",

  defaults() {
    return {
      version: 2,
      best: 0,
      runs: 0,
      shapes: 0,
      perfects: 0,
      sparks: 0,
      theme: "neon",
      owned: ["neon", "clear"],
      missions: { active: [], completed: 0 },
      // cells : le meilleur essai du jour, une lettre par forme (p = PERFECT, h = réussi, x = raté)
      daily: { key: null, attempts: 0, best: 0, perfects: 0, cells: "", stars: 0, streak: 0, lastPlayedKey: null, starsByDay: {} },
      settings: { soundVolume: 0.8, musicVolume: 0.5, vibration: true },
      tutorialDone: false
    };
  },

  data: null,

  load() {
    const defaults = this.defaults();
    let stored = null;

    try {
      stored = JSON.parse(localStorage.getItem(this.KEY));
    } catch {
      stored = null;
    }

    if (stored && typeof stored === "object") {
      this.data = {
        ...defaults,
        ...stored,
        missions: { ...defaults.missions, ...stored.missions },
        daily: { ...defaults.daily, ...stored.daily },
        settings: { ...defaults.settings, ...stored.settings }
      };
      this.importOldSettings();
      // Le Daily a changé de règles : un essai de l'ancien format ne compte plus.
      if (stored.daily && !stored.daily.starsByDay) this.data.daily = { ...defaults.daily, streak: stored.daily.streak || 0, lastPlayedKey: stored.daily.lastPlayedKey || null };
      return;
    }

    this.data = defaults;
    this.importFirstVersion();
  },

  // Avant les curseurs de volume, les réglages étaient de simples oui / non.
  importOldSettings() {
    const { settings } = this.data;
    if (settings.sound === false) settings.soundVolume = 0;
    if (settings.music === false) settings.musicVolume = 0;
    delete settings.sound;
    delete settings.music;
  },

  // Les joueurs de la V1 gardent leur record et leur réglage de son.
  importFirstVersion() {
    try {
      const best = Number.parseInt(localStorage.getItem("neonSwipe.bestScore"), 10);
      if (best > 0) {
        this.data.best = best;
        this.data.tutorialDone = true;
      }
      if (localStorage.getItem("neonSwipe.soundOn") === "0") {
        this.data.settings.soundVolume = 0;
        this.data.settings.musicVolume = 0;
      }
    } catch {
      // Pas de stockage : rien à importer.
    }
  },

  write() {
    try {
      localStorage.setItem(this.KEY, JSON.stringify(this.data));
    } catch {
      // Pas de stockage : la sauvegarde vaut pour la séance.
    }
  }
};

Save.load();

const PREFERS_REDUCED_MOTION =
  window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;

// src/audio.js
// Tout le son du jeu est synthétisé (Web Audio) : aucun fichier à charger.
// Effets et musique sont dans la même gamme (la mineur pentatonique), donc chaque
// réussite sonne juste par-dessus la musique.

// Niveaux quand le curseur est à 100 %. La musique reste loin derrière les effets.
const MUSIC_LEVEL = 1.5;
const EFFECTS_LEVEL = 2;

const SoundManager = {
  context: null,
  master: null,
  effects: null,
  musicBus: null,
  musicFilter: null,
  isMutedByPlatform: false,

  get isOn() {
    return Save.data.settings.soundVolume > 0 && !this.isMutedByPlatform;
  },

  get isMusicOn() {
    return Save.data.settings.musicVolume > 0 && !this.isMutedByPlatform;
  },

  // L'oreille entend en logarithme : au carré, le milieu du curseur sonne comme la moitié.
  get musicGain() {
    return this.isMusicOn ? MUSIC_LEVEL * Save.data.settings.musicVolume ** 2 : 0;
  },

  get effectsGain() {
    return this.isOn ? EFFECTS_LEVEL * Save.data.settings.soundVolume ** 2 : 0;
  },

  // iOS et Chrome exigent un geste du joueur avant tout son.
  unlock() {
    const AudioContextClass = window.AudioContext || window.webkitAudioContext;
    if (!AudioContextClass) return;
    if (!this.context) this.build(new AudioContextClass());
    if (this.context.state !== "running" && !document.hidden) {
      this.context.resume().catch(() => {});
    }
    Music.start();
  },

  build(context) {
    this.context = context;

    const compressor = context.createDynamicsCompressor();
    compressor.threshold.value = -14;
    compressor.ratio.value = 5;
    compressor.connect(context.destination);

    this.master = context.createGain();
    this.master.connect(compressor);

    this.effects = context.createGain();
    this.effects.gain.value = this.effectsGain;
    this.effects.connect(this.master);

    this.musicFilter = context.createBiquadFilter();
    this.musicFilter.type = "lowpass";
    this.musicFilter.frequency.value = 1100;
    this.musicBus = context.createGain();
    this.musicBus.gain.value = this.musicGain;
    this.musicBus.connect(this.musicFilter).connect(this.master);

    const noise = context.createBuffer(1, context.sampleRate * 0.4, context.sampleRate);
    const samples = noise.getChannelData(0);
    for (let index = 0; index < samples.length; index += 1) samples[index] = Math.random() * 2 - 1;
    this.noise = noise;
  },

  applySettings() {
    if (!this.context) return;
    this.musicBus.gain.setTargetAtTime(this.musicGain, this.context.currentTime, 0.08);
    this.effects.gain.setTargetAtTime(this.effectsGain, this.context.currentTime, 0.02);
  },

  suspend() {
    this.context?.suspend?.().catch(() => {});
  },

  resume() {
    this.context?.resume?.().catch(() => {});
  },

  tone({ type = "sine", fromHz, toHz = fromHz, durationMs, volume = 0.18, delayMs = 0 }) {
    if (!this.isOn || !this.context || this.context.state !== "running") return;

    const startAt = this.context.currentTime + delayMs / 1000;
    const endAt = startAt + durationMs / 1000;
    const oscillator = this.context.createOscillator();
    const gain = this.context.createGain();

    oscillator.type = type;
    oscillator.frequency.setValueAtTime(fromHz, startAt);
    oscillator.frequency.exponentialRampToValueAtTime(toHz, endAt);
    gain.gain.setValueAtTime(0.0001, startAt);
    gain.gain.exponentialRampToValueAtTime(volume, startAt + 0.008);
    gain.gain.exponentialRampToValueAtTime(volume * 0.02, endAt);
    gain.gain.linearRampToValueAtTime(0, endAt + 0.015);

    oscillator.connect(gain).connect(this.effects);
    oscillator.start(startAt);
    oscillator.stop(endAt + 0.02);
  },

  // La note monte avec la série de PERFECT, puis se balance entre trois notes :
  // au-delà, l'aigu répété à chaque coup fatigue.
  playSuccess(perfectStreak) {
    const scale = [0, 3, 5, 7, 10, 12, 15, 17];
    const step = perfectStreak < scale.length ? perfectStreak : scale.length - 1 - (perfectStreak % 3);
    const frequency = 440 * Math.pow(2, scale[step] / 12);
    this.tone({ type: "triangle", fromHz: frequency, durationMs: 170, volume: 0.3 });
    if (perfectStreak > 0) this.tone({ fromHz: frequency * 1.5, durationMs: 240, volume: 0.07, delayMs: 45 });
  },

  playThrow() {
    this.tone({ type: "sine", fromHz: 220, toHz: 520, durationMs: 70, volume: 0.09 });
  },

  playRuleChange() {
    this.tone({ type: "sine", fromHz: 659.25, durationMs: 90, volume: 0.12 });
    this.tone({ type: "sine", fromHz: 987.77, durationMs: 140, volume: 0.12, delayMs: 80 });
  },

  playStage() {
    [440, 523.25, 659.25, 880].forEach((fromHz, index) => {
      this.tone({ type: "triangle", fromHz, durationMs: 180, volume: 0.1, delayMs: index * 70 });
    });
  },

  playReward() {
    [880, 1046.5, 1318.5].forEach((fromHz, index) => {
      this.tone({ type: "sine", fromHz, durationMs: 160, volume: 0.12, delayMs: index * 80 });
    });
  },

  playShield() {
    [440, 659.25, 880].forEach((fromHz, index) => {
      this.tone({ fromHz, durationMs: 420, volume: 0.13, delayMs: index * 55 });
    });
  },

  playShieldBreak() {
    this.tone({ type: "triangle", fromHz: 880, toHz: 220, durationMs: 260, volume: 0.24 });
    this.tone({ fromHz: 330, toHz: 440, durationMs: 260, volume: 0.14, delayMs: 200 });
  },

  playVictory() {
    [440, 523.25, 659.25, 880, 1046.5, 1318.5].forEach((fromHz, index) => {
      this.tone({ type: "triangle", fromHz, durationMs: 420, volume: 0.17, delayMs: index * 95 });
    });
    [440, 659.25, 880].forEach((fromHz) => this.tone({ fromHz, durationMs: 1100, volume: 0.1, delayMs: 620 }));
  },

  playNudge() {
    this.tone({ type: "triangle", fromHz: 196, toHz: 165, durationMs: 160, volume: 0.14 });
  },

  playGameOver() {
    this.tone({ type: "triangle", fromHz: 262, toHz: 82, durationMs: 460, volume: 0.32 });
  }
};

// Musique d'ambiance, jouée très en retrait : nappes, basse ronde, notes de carillon tirées
// au hasard dans l'accord. Rien ne se répète à l'identique et, toutes les 32 mesures, la
// moitié des instruments se tait : c'est ce qui évite de casser la tête.
const Music = {
  BPM: 88,
  STEPS_PER_BAR: 8, // croches
  // Une mesure chacun : Am7, Fmaj7, Cmaj7, G6, Dm7, Am7, Fmaj7, Em7 (basse, puis accord en Hz)
  CHORDS: [
    [110, 261.63, 329.63, 392],
    [87.31, 261.63, 329.63, 440],
    [130.81, 246.94, 329.63, 392],
    [98, 246.94, 293.66, 329.63],
    [73.42, 261.63, 349.23, 440],
    [110, 261.63, 329.63, 392],
    [87.31, 220, 261.63, 329.63],
    [82.41, 246.94, 293.66, 392]
  ],
  // Par partie de 8 mesures : ce qui joue en plus des nappes.
  SECTIONS: [
    { bass: true, chimes: 0.45, beat: false },
    { bass: true, chimes: 0.6, beat: true },
    { bass: true, chimes: 0.35, beat: true },
    { bass: false, chimes: 0.3, beat: false }
  ],

  timerId: null,
  step: 0,
  nextStepAt: 0,
  intensity: 0,

  start() {
    if (this.timerId !== null || !SoundManager.context) return;
    this.nextStepAt = SoundManager.context.currentTime + 0.1;
    this.timerId = setInterval(() => this.schedule(), 60);
  },

  // 0 = accueil, 1 = début de partie, 2 = SHUFFLE, 3 = DRIFT et au-delà.
  setIntensity(intensity) {
    if (this.intensity === intensity) return;
    this.intensity = intensity;
    this.openFilter();
  },

  openFilter() {
    if (!SoundManager.context) return;
    const cutoff = [1100, 1400, 1700, 2000][this.intensity];
    SoundManager.musicFilter.frequency.setTargetAtTime(cutoff, SoundManager.context.currentTime, 0.8);
  },

  // Fin de partie : la musique passe sous l'eau ; elle remonte à la partie suivante.
  muffle() {
    if (!SoundManager.context) return;
    SoundManager.musicFilter.frequency.setTargetAtTime(320, SoundManager.context.currentTime, 0.1);
  },

  schedule() {
    const context = SoundManager.context;
    if (context.state !== "running" || !SoundManager.isMusicOn) return;

    const stepSeconds = 60 / this.BPM / 2;
    // Onglet resté en arrière-plan : on repart de maintenant, sans rattraper le retard.
    if (this.nextStepAt < context.currentTime) this.nextStepAt = context.currentTime + 0.05;

    while (this.nextStepAt < context.currentTime + 0.2) {
      this.playStep(this.step, this.nextStepAt, stepSeconds);
      this.nextStepAt += stepSeconds;
      this.step += 1;
    }
  },

  playStep(step, time, stepSeconds) {
    const bar = Math.floor(step / this.STEPS_PER_BAR);
    const beat = step % this.STEPS_PER_BAR;
    const [bass, ...notes] = this.CHORDS[bar % this.CHORDS.length];
    const section = this.SECTIONS[Math.floor(bar / 8) % this.SECTIONS.length];
    const barSeconds = stepSeconds * this.STEPS_PER_BAR;

    if (beat === 0) {
      notes.forEach((frequency, index) => {
        this.voice("triangle", frequency * (1 + (index - 1) * 0.002), time, barSeconds * 1.15, 0.05, barSeconds * 0.35);
      });
    }

    if (section.bass && this.intensity > 0 && (beat === 0 || beat === 5)) {
      this.voice("sine", bass, time, stepSeconds * (beat === 0 ? 3.6 : 2.4), 0.16, 0.03);
      // Une octave au-dessus, tout bas : les téléphones ne rendent pas le grave.
      this.voice("triangle", bass * 2, time, stepSeconds * 2, 0.035, 0.03);
    }

    if (Math.random() < section.chimes * (beat % 2 === 0 ? 1 : 0.45)) {
      const note = notes[Math.floor(Math.random() * notes.length)] * (Math.random() < 0.35 ? 2 : 1);
      const volume = 0.035 + Math.random() * 0.025;
      this.voice("sine", note, time, 0.9, volume, 0.012);
      this.voice("sine", note, time + stepSeconds * 1.5, 0.8, volume * 0.35, 0.012);
    }

    if (section.beat && this.intensity >= 2) {
      if (beat === 0 || beat === 4) this.thump(time);
      if (this.intensity >= 3 && beat % 2 === 1) this.shaker(time);
    }
  },

  voice(type, frequency, time, seconds, volume, attack) {
    const context = SoundManager.context;
    const oscillator = context.createOscillator();
    const gain = context.createGain();
    oscillator.type = type;
    oscillator.frequency.value = frequency;
    const endAt = time + Math.max(seconds, attack + 0.05);
    gain.gain.setValueAtTime(0, time);
    gain.gain.linearRampToValueAtTime(volume, time + attack);
    gain.gain.exponentialRampToValueAtTime(volume * 0.02, endAt);
    gain.gain.linearRampToValueAtTime(0, endAt + 0.03);
    oscillator.connect(gain).connect(SoundManager.musicBus);
    oscillator.start(time);
    oscillator.stop(endAt + 0.04);
  },

  thump(time) {
    const context = SoundManager.context;
    const oscillator = context.createOscillator();
    const gain = context.createGain();
    oscillator.frequency.setValueAtTime(95, time);
    oscillator.frequency.exponentialRampToValueAtTime(45, time + 0.12);
    gain.gain.setValueAtTime(0, time);
    gain.gain.linearRampToValueAtTime(0.13, time + 0.006);
    gain.gain.exponentialRampToValueAtTime(0.0001, time + 0.24);
    oscillator.connect(gain).connect(SoundManager.musicBus);
    oscillator.start(time);
    oscillator.stop(time + 0.26);
  },

  shaker(time) {
    const context = SoundManager.context;
    const source = context.createBufferSource();
    const filter = context.createBiquadFilter();
    const gain = context.createGain();
    source.buffer = SoundManager.noise;
    filter.type = "bandpass";
    filter.frequency.value = 2600;
    gain.gain.setValueAtTime(0.012, time);
    gain.gain.exponentialRampToValueAtTime(0.0001, time + 0.07);
    source.connect(filter).connect(gain).connect(SoundManager.musicBus);
    source.start(time);
    source.stop(time + 0.09);
  }
};

const Haptics = {
  play(pattern) {
    if (Save.data.settings.vibration) navigator.vibrate?.(pattern);
  }
};

// src/themes.js
// Une palette = 4 couleurs de coins + 3 couleurs pièges (DECOYS), qui ne sont sur aucun coin.
// `clear` est pensée pour les daltoniens : les 4 couleurs diffèrent aussi en luminosité.
// tools/check.mjs vérifie que les couleurs restent distinctes.
const THEMES = [
  { id: "neon", name: "NEON", price: 0, green: "#4dff88", red: "#ff4560", blue: "#4da6ff", yellow: "#efff2e", decoys: ["#ff2bda", "#9a4dff", "#ffffff"] },
  { id: "clear", name: "CLEAR", note: "Colorblind friendly", price: 0, green: "#f2f7ff", red: "#ff7a1a", blue: "#2f62ff", yellow: "#ffe600", decoys: ["#7d8798", "#7d8798", "#7d8798"] },
  { id: "sunset", name: "SUNSET", price: 80, green: "#4fd8ff", red: "#ff4d5e", blue: "#b45cff", yellow: "#ffc53d", decoys: ["#ffffff", "#7dff9b", "#8f9bb0"] },
  { id: "candy", name: "CANDY", price: 150, green: "#5ff5c8", red: "#ff5fae", blue: "#8d7bff", yellow: "#ffe45c", decoys: ["#ffffff", "#ff8a3d", "#8f9bb0"] },
  { id: "arcade", name: "ARCADE", price: 250, green: "#00e5ff", red: "#ff3344", blue: "#ffa3f0", yellow: "#ffe600", decoys: ["#ffffff", "#5dff6b", "#5a6bff"] },
  { id: "toxic", name: "TOXIC", price: 400, green: "#a8ff00", red: "#ff2ee0", blue: "#00c8ff", yellow: "#ff8a00", decoys: ["#ffffff", "#ffee5c", "#7a5cff"] },
  { id: "royal", name: "ROYAL", price: 600, green: "#ffffff", red: "#ff4058", blue: "#4a7dff", yellow: "#ffc933", decoys: ["#5dffa0", "#ff7be5", "#7d8798"] }
];

const Themes = {
  get current() {
    return THEMES.find((theme) => theme.id === Save.data.theme) || THEMES[0];
  },

  // NEON_COLORS est la seule source de couleurs du canvas ; le CSS lit --c-*.
  apply(theme = this.current) {
    ["green", "red", "blue", "yellow"].forEach((colorId) => {
      NEON_COLORS[colorId] = theme[colorId];
      document.documentElement.style.setProperty(`--c-${colorId}`, theme[colorId]);
    });
    VOID_COLOR_IDS.forEach((colorId, index) => {
      NEON_COLORS[colorId] = theme.decoys[index];
    });
  },

  isOwned(theme) {
    return Save.data.owned.includes(theme.id);
  },

  select(theme) {
    if (!this.isOwned(theme)) return false;
    Save.data.theme = theme.id;
    Save.write();
    this.apply(theme);
    return true;
  },

  buy(theme) {
    if (this.isOwned(theme) || Save.data.sparks < theme.price) return false;
    Save.data.sparks -= theme.price;
    Save.data.owned.push(theme.id);
    return this.select(theme);
  }
};

// src/progression.js
// Quel niveau à quel score. La progression 1 à 22 (GAME_PHASES / LEVEL_MODIFIERS)
// n'est pas modifiée : ce fichier ajoute la suite sans fin et le défi du jour.

// Étapes montrées au joueur : elles regroupent les niveaux de GAME_PHASES.
const STAGES = [
  { startScore: 0, name: "WARM UP" },
  { startScore: 4, name: "SWITCH", hint: "Now the rule changes on its own" },
  { startScore: 12, name: "SHUFFLE" },
  { startScore: 22, name: "DRIFT" },
  { startScore: 40, name: "FLOW" },
  { startScore: 65, name: "GAPS" },
  { startScore: 71, name: "BURST" }
];

const FAST_START_BEST = 40;
const ENDLESS_START_SCORE = 91;
const ENDLESS_STAGE_LENGTH = 10;
const ENDLESS_FIRST_LEVEL = 23;
const DAILY_FIRST_LEVEL = 101;
const DAILY_FIRST_MONDAY = 7; // Days.number du lundi 7 décembre 2026

// Effets déjà codés dans sketch.js, présentés au joueur sous un nom et une phrase.
const TWISTS = [
  { name: "PULSE", hint: "The walls shrink and grow", modifiers: { pulse: true } },
  { name: "DECOYS", hint: "No match? Let it fall", modifiers: { void: true } },
  { name: "TWINS", hint: "Two at once, left one first", modifiers: { twin: true } },
  { name: "PENDULUM", hint: "The walls swing back and forth", modifiers: { pendulum: true } },
  { name: "MIRAGE", hint: "It shows its true self at the top", modifiers: { reveal: true } },
  { name: "BLINK", hint: "The walls keep hiding", modifiers: { blink: true } },
  { name: "SCATTER", hint: "The walls jump after every hit", modifiers: { scatter: true } },
  { name: "AMBUSH", hint: "Shapes come from the sides", modifiers: { spawn: "side" } },
  { name: "SKYFALL", hint: "Shapes drop from the top", modifiers: { spawn: "top" } },
  { name: "CHAOS", hint: "Shapes come from anywhere", modifiers: { randomSpawn: true } }
];

// Après la première boucle, deux effets à la fois : un sur les murs, un sur les formes.
const WALL_TWISTS = ["PULSE", "PENDULUM", "SCATTER", "BLINK"];
const SHAPE_TWISTS = ["DECOYS", "TWINS", "MIRAGE", "AMBUSH", "SKYFALL", "CHAOS"];

// --- Daily : un parcours de 30 formes, le même pour tous, avec une ligne d'arrivée ---

const DAILY_ACT_LENGTH = 10;
const DAILY_LENGTH = 30;

// Effet de la partie classique, réservé au Daily sous un nom.
const DAILY_EXTRA_TWISTS = [{ name: "ORBIT", hint: "The walls travel around", modifiers: { slide: true } }];

// Du lundi au dimanche, de plus en plus dur. Le classement vient de tools/human.mjs.
// Le week-end, un deuxième effet arrive au dernier acte.
const DAILY_WEEK = [
  { pool: ["ORBIT", "BLINK", "CHAOS"] },
  { pool: ["AMBUSH", "TWINS"] },
  { pool: ["PENDULUM", "DECOYS"] },
  { pool: ["MIRAGE", "SKYFALL"] },
  { pool: ["PULSE", "SCATTER"] },
  { pool: ["BLINK", "ORBIT", "BLINK"], finale: ["SKYFALL"] },
  { pool: ["SCATTER", "PULSE", "PENDULUM"], finale: ["CHAOS"] }
];

const DAILY_ACTS = [
  { hint: null, modifiers: { fallDifficulty: "easy" } },
  { hint: "Now the colors move", modifiers: { permutation: "color", permutationFrequency: "each", fallDifficulty: "medium" } },
  { hint: "Now everything moves", modifiers: { permutation: "both", permutationFrequency: "each", fallDifficulty: "medium", rhythmDifficulty: "medium" } }
];

const Progression = {
  mode: "classic",
  dailyTwist: null,
  dailyFinale: null,
  runSeed: 1,

  startClassic() {
    this.mode = "classic";
    this.dailyTwist = null;
    Rng.seedRandomly();
    this.runSeed = Rng.baseSeed;
  },

  startDaily(dayKey) {
    this.mode = "daily";
    this.dailyTwist = this.getDailyTwist(dayKey);
    this.dailyFinale = this.getDailyCourse(dayKey).finale;
    Rng.seed(Rng.hash("neon-daily", dayKey));
    this.runSeed = Rng.baseSeed;
  },

  getDailyTwist(dayKey) {
    return this.getDailyCourse(dayKey).twist;
  },

  // Chaque jour de la semaine a sa liste, parcourue une semaine après l'autre.
  getDailyCourse(dayKey) {
    const dayIndex = Days.number(dayKey) - DAILY_FIRST_MONDAY;
    const week = Math.floor(dayIndex / 7);
    const { pool, finale } = DAILY_WEEK[dayIndex - week * 7];
    const pick = (names) => [...TWISTS, ...DAILY_EXTRA_TWISTS].find((twist) => twist.name === names[((week % names.length) + names.length) % names.length]);
    return { twist: pick(pool), finale: finale ? pick(finale) : null };
  },

  getAct(score) {
    return Math.min(Math.floor(score / DAILY_ACT_LENGTH), DAILY_ACTS.length - 1);
  },

  getActName(act) {
    return act === 2 && this.dailyFinale ? `${this.dailyTwist.name} + ${this.dailyFinale.name}` : `ACT ${act + 1}`;
  },

  getActHint(act) {
    return act === 2 && this.dailyFinale ? this.dailyFinale.hint : DAILY_ACTS[act].hint;
  },

  getPhase(score) {
    if (this.mode === "daily") {
      const act = this.getAct(score);
      return { level: DAILY_FIRST_LEVEL + act, ruleName: "COLOR", startScore: act * DAILY_ACT_LENGTH };
    }

    if (score >= ENDLESS_START_SCORE) {
      const index = Math.floor((score - ENDLESS_START_SCORE) / ENDLESS_STAGE_LENGTH);
      return {
        level: ENDLESS_FIRST_LEVEL + index,
        ruleName: "COLOR",
        startScore: ENDLESS_START_SCORE + index * ENDLESS_STAGE_LENGTH
      };
    }

    return GAME_PHASES.findLast((phase) => score >= phase.startScore);
  },

  getModifiers(level) {
    if (level >= DAILY_FIRST_LEVEL && this.mode === "daily") {
      const act = Math.min(level - DAILY_FIRST_LEVEL, DAILY_ACTS.length - 1);
      return {
        ...DEFAULT_MODIFIERS,
        ...DAILY_ACTS[act].modifiers,
        ...this.dailyTwist.modifiers,
        ...(act === 2 ? this.dailyFinale?.modifiers : null)
      };
    }

    if (level >= ENDLESS_FIRST_LEVEL) {
      return {
        ...DEFAULT_MODIFIERS,
        permutation: "both",
        permutationFrequency: "each",
        fallDifficulty: "medium",
        rhythmDifficulty: "medium",
        ...Object.assign({}, ...this.getEndlessTwists(level).map((twist) => twist.modifiers))
      };
    }

    const modifiers = { ...DEFAULT_MODIFIERS, ...(LEVEL_MODIFIERS[level] || {}) };
    // Un joueur qui a déjà dépassé 40 n'attend plus entre deux formes au début.
    if (Save.data.best >= FAST_START_BEST && modifiers.rhythmDifficulty === "easy") modifiers.rhythmDifficulty = "medium";
    return modifiers;
  },

  getEndlessTwists(level) {
    const index = level - ENDLESS_FIRST_LEVEL;
    if (index < TWISTS.length) return [TWISTS[index]];

    const pick = (names, salt) => {
      const name = names[Rng.hash(this.runSeed, level, salt) % names.length];
      return TWISTS.find((twist) => twist.name === name);
    };
    return [pick(WALL_TWISTS, "wall"), pick(SHAPE_TWISTS, "shape")];
  },

  // Étape affichée : { index, name, hint, startScore, nextScore }
  getStage(score) {
    if (this.mode === "daily") {
      const index = this.getAct(score);
      return {
        index,
        name: this.getActName(index),
        hint: this.getActHint(index),
        startScore: index * DAILY_ACT_LENGTH,
        nextScore: (index + 1) * DAILY_ACT_LENGTH
      };
    }

    if (score >= ENDLESS_START_SCORE) {
      const phase = this.getPhase(score);
      const twists = this.getEndlessTwists(phase.level);
      return {
        index: STAGES.length + phase.level - ENDLESS_FIRST_LEVEL,
        name: twists.map((twist) => twist.name).join(" + "),
        hint: twists.length === 1 ? twists[0].hint : null,
        startScore: phase.startScore,
        nextScore: phase.startScore + ENDLESS_STAGE_LENGTH
      };
    }

    const index = STAGES.findLastIndex((stage) => score >= stage.startScore);
    return {
      index,
      name: STAGES[index].name,
      // Les phrases d'aide ne servent qu'à la toute première partie.
      hint: Save.data.runs === 0 ? STAGES[index].hint ?? null : null,
      startScore: STAGES[index].startScore,
      nextScore: STAGES[index + 1]?.startScore ?? ENDLESS_START_SCORE
    };
  }
};

// src/meta.js
// Ce qui donne envie de revenir : sparks, missions, défi du jour, records.

const PERFECT_WINDOW_MS = 650; // swipe parti moins de 650 ms après l'apparition
const CONTINUE_PRICE = 20;
const CONTINUE_MIN_SCORE = 8;
const DAILY_MAX_ATTEMPTS = 3;
const DAILY_STAR_REWARDS = [15, 25, 60]; // une étoile par acte terminé
const SHIELD_STREAK = 10; // 10 PERFECT de suite : la prochaine erreur est pardonnée

// Chaque type devient plus dur à mesure que le joueur termine des missions (tier).
const MISSION_TYPES = {
  score: { targets: [8, 15, 25, 40, 55, 75, 100], scope: "run", text: (n) => `Score ${n} in one run` },
  perfect: { targets: [5, 10, 18, 30, 45, 60], scope: "run", text: (n) => `Get ${n} PERFECT in one run` },
  streak: { targets: [3, 5, 8, 12, 18, 25], scope: "run", text: (n) => `Get ${n} PERFECT in a row` },
  runs: { targets: [3, 5, 8, 12, 15], scope: "total", text: (n) => `Play ${n} runs` },
  shapes: { targets: [30, 80, 150, 300, 500], scope: "total", text: (n) => `Land ${n} shapes` },
  daily: { targets: [1], scope: "total", text: () => "Play a daily challenge" }
};
const MISSION_COUNT = 3;

const Meta = {
  run: null,

  init() {
    this.fillMissions();
    this.refreshDaily();
    Save.write();
  },

  // --- Partie en cours ---------------------------------------------------------

  // isPractice : Daily rejoué pour s'entraîner. Rien n'est compté, ni essai ni étoile.
  startRun(mode, isPractice = false) {
    this.run = {
      mode,
      isPractice: mode === "daily" && isPractice,
      cells: "",
      hasShield: false,
      perfects: 0,
      perfectStreak: 0,
      longestStreak: 0,
      sparks: 0,
      shapes: 0,
      hasContinued: false,
      hasBeatenBest: false,
      isReported: false,
      previousBest: Save.data.best
    };

    if (mode === "daily") {
      const daily = this.refreshDaily();
      this.run.previousBest = daily.best;
      if (isPractice) return;
      daily.attempts += 1;
      if (daily.lastPlayedKey !== daily.key) {
        daily.streak = Days.areConsecutive(daily.lastPlayedKey, daily.key) ? daily.streak + 1 : 1;
        daily.lastPlayedKey = daily.key;
      }
      Save.write();
    }
  },

  // Renvoie la série de PERFECT en cours (0 si ce coup n'en est pas un).
  registerHit(reactionMs) {
    const run = this.run;
    run.shapes += 1;
    Save.data.shapes += 1;

    if (reactionMs > PERFECT_WINDOW_MS) {
      run.cells += "h";
      run.perfectStreak = 0;
      return 0;
    }

    run.cells += "p";

    run.perfects += 1;
    run.perfectStreak += 1;
    run.longestStreak = Math.max(run.longestStreak, run.perfectStreak);
    Save.data.perfects += 1;
    this.earn(run.perfectStreak % 5 === 0 ? 3 : 1);
    return run.perfectStreak;
  },

  // Vrai au moment où la série donne le bouclier.
  claimShield() {
    const { run } = this;
    if (run.hasShield || run.perfectStreak === 0 || run.perfectStreak % SHIELD_STREAK !== 0) return false;
    run.hasShield = true;
    return true;
  },

  // Vrai si une erreur vient d'être pardonnée.
  spendShield() {
    if (!this.run.hasShield) return false;
    this.run.hasShield = false;
    this.run.perfectStreak = 0;
    return true;
  },

  earn(sparks) {
    Save.data.sparks += sparks;
    if (this.run) this.run.sparks += sparks;
  },

  // Bilan de fin de partie. Après un CONTINUE, il est refait sans recompter la partie.
  finishRun(score) {
    const run = this.run;
    const isDaily = run.mode === "daily";
    const daily = isDaily ? this.finishDaily(score) : null;
    const isNewBest = isDaily ? daily.isNewBest : score > Save.data.best;
    if (!isDaily && isNewBest) Save.data.best = score;
    if (!run.isReported) Save.data.runs += 1;

    const completedMissions = this.updateMissions({
      score: isDaily ? 0 : score,
      perfect: run.perfects,
      streak: run.longestStreak,
      runs: run.isReported ? 0 : 1,
      shapes: run.shapes,
      daily: isDaily && !run.isPractice ? 1 : 0
    });

    run.shapes = 0;
    run.isReported = true;
    Save.write();

    return {
      score,
      isDaily,
      isNewBest,
      best: isDaily ? Save.data.daily.best : Save.data.best,
      previousBest: run.previousBest,
      sparks: run.sparks,
      perfects: run.perfects,
      longestStreak: run.longestStreak,
      completedMissions,
      daily,
      canContinue: this.canContinue(score)
    };
  },

  canContinue(score) {
    return (
      this.run.mode === "classic" &&
      !this.run.hasContinued &&
      score >= CONTINUE_MIN_SCORE &&
      Save.data.sparks >= CONTINUE_PRICE
    );
  },

  payContinue() {
    Save.data.sparks -= CONTINUE_PRICE;
    this.run.hasContinued = true;
    this.run.perfectStreak = 0;
    Save.write();
  },

  // --- Missions ------------------------------------------------------------------

  createMission(excludedTypes) {
    const tier = Math.floor(Save.data.missions.completed / MISSION_COUNT);
    const candidates = Object.keys(MISSION_TYPES).filter((type) => {
      if (excludedTypes.includes(type)) return false;
      return type !== "daily" || Save.data.daily.lastPlayedKey !== Days.key();
    });
    const type = candidates[Math.floor(Math.random() * candidates.length)];
    const { targets } = MISSION_TYPES[type];
    return {
      type,
      target: targets[Math.min(tier, targets.length - 1)],
      progress: 0,
      reward: 20 + Math.min(tier, 6) * 10
    };
  },

  fillMissions() {
    const { active } = Save.data.missions;
    // Une sauvegarde d'une autre version peut contenir un type disparu.
    Save.data.missions.active = active.filter((mission) => MISSION_TYPES[mission.type]);
    while (Save.data.missions.active.length < MISSION_COUNT) {
      const usedTypes = Save.data.missions.active.map((mission) => mission.type);
      Save.data.missions.active.push(this.createMission(usedTypes));
    }
  },

  updateMissions(results) {
    const completed = [];

    Save.data.missions.active = Save.data.missions.active.filter((mission) => {
      const value = results[mission.type];
      mission.progress = MISSION_TYPES[mission.type].scope === "total"
        ? mission.progress + value
        : Math.max(mission.progress, value);
      if (mission.progress < mission.target) return true;
      completed.push(mission);
      return false;
    });

    completed.forEach((mission) => {
      this.earn(mission.reward);
      Save.data.missions.completed += 1;
    });
    this.fillMissions();
    return completed;
  },

  getMissionText(mission) {
    return MISSION_TYPES[mission.type].text(mission.target);
  },

  // --- Défi du jour -----------------------------------------------------------------

  refreshDaily() {
    const { daily } = Save.data;
    const today = Days.key();
    if (daily.key !== today) {
      Object.assign(daily, { key: today, attempts: 0, best: 0, perfects: 0, cells: "", stars: 0 });
      const isStreakAlive = daily.lastPlayedKey === today || Days.areConsecutive(daily.lastPlayedKey, today);
      if (!isStreakAlive) daily.streak = 0;
      // Seule la semaine en cours est affichée.
      const week = Days.week(today);
      daily.starsByDay = Object.fromEntries(Object.entries(daily.starsByDay).filter(([key]) => week.includes(key)));
    }
    return daily;
  },

  get dailyAttemptsLeft() {
    return Math.max(DAILY_MAX_ATTEMPTS - this.refreshDaily().attempts, 0);
  },

  // Résultat d'un essai. Le meilleur va le plus loin ; à égalité, celui qui a le plus de PERFECT.
  finishDaily(score) {
    const { run } = this;
    const { daily } = Save.data;
    const isCleared = score >= DAILY_LENGTH;
    const cells = isCleared ? run.cells : `${run.cells}x`;
    const stars = Math.floor(score / DAILY_ACT_LENGTH);
    const isNewBest = !run.isPractice && score * 100 + run.perfects > daily.best * 100 + daily.perfects;
    let reward = 0;

    if (isNewBest) Object.assign(daily, { best: score, perfects: run.perfects, cells });
    if (!run.isPractice && stars > daily.stars) {
      reward = DAILY_STAR_REWARDS.slice(daily.stars, stars).reduce((sum, value) => sum + value, 0);
      this.earn(reward);
      daily.stars = stars;
    }
    if (!run.isPractice) daily.starsByDay[daily.key] = daily.stars;
    return { isCleared, cells, stars, reward, isNewBest, isPractice: run.isPractice, isFlawless: isCleared && run.perfects === DAILY_LENGTH };
  }
};

// src/platform.js
// Où tourne le jeu ? CrazyGames impose son SDK (pub, pause, son) ; ailleurs, rien.
// Le reste du code ne parle qu'à Platform, jamais au SDK.

// Adresse publique du jeu, ajoutée aux scores partagés.
const PUBLIC_URL = "https://ma1xxa0mb.github.io/swipe-color-shape-game/";

const Platform = {
  sdk: null,

  get isCrazyGames() {
    const fromCrazyGames = (url) => /(^|\.)crazygames\.[a-z.]+$/.test(url);
    try {
      return (
        fromCrazyGames(window.location.hostname) ||
        (document.referrer !== "" && window.self !== window.top && fromCrazyGames(new URL(document.referrer).hostname))
      );
    } catch {
      return false;
    }
  },

  async init() {
    // Sur notre site seulement : dans un portail, le jeu est une page parmi d'autres.
    if (window.location.href.startsWith(PUBLIC_URL)) navigator.serviceWorker?.register("sw.js").catch(() => {});
    if (!this.isCrazyGames) return;

    try {
      await new Promise((resolve, reject) => {
        const script = document.createElement("script");
        script.src = "https://sdk.crazygames.com/crazygames-sdk-v3.js";
        script.onload = resolve;
        script.onerror = reject;
        document.head.append(script);
      });
      await window.CrazyGames.SDK.init();
      this.sdk = window.CrazyGames.SDK;

      const applySettings = (settings) => {
        SoundManager.isMutedByPlatform = Boolean(settings?.muteAudio);
        SoundManager.applySettings();
      };
      applySettings(this.sdk.game.settings);
      this.sdk.game.addSettingsChangeListener(applySettings);
    } catch (error) {
      // Le jeu marche sans SDK : on ne bloque jamais le joueur.
      console.warn("CrazyGames SDK unavailable", error);
      this.sdk = null;
    }
  },

  call(action) {
    try {
      this.sdk?.game[action]();
    } catch (error) {
      console.warn(`CrazyGames SDK: ${action} failed`, error);
    }
  },

  gameplayStart() {
    this.call("gameplayStart");
  },

  gameplayStop() {
    this.call("gameplayStop");
  },

  celebrate() {
    this.call("happytime");
  },

  // Les portails interdisent les liens sortants : pas de bouton SHARE chez eux.
  get canShare() {
    return !this.isCrazyGames;
  },

  getShareUrl(score) {
    return score ? `${PUBLIC_URL}?c=${score}` : PUBLIC_URL;
  },

  // Score à battre reçu par un lien de défi (?c=42).
  get challengeScore() {
    const value = Number.parseInt(new URLSearchParams(window.location.search).get("c"), 10);
    return value > 0 && value < 10000 ? value : 0;
  },

  // Renvoie "shared", "copied", "cancelled" ou "failed".
  async share(text) {
    if (navigator.share && window.matchMedia("(pointer: coarse)").matches) {
      try {
        await navigator.share({ text });
        return "shared";
      } catch (error) {
        if (error.name === "AbortError") return "cancelled";
      }
    }
    try {
      await navigator.clipboard.writeText(text);
      return "copied";
    } catch {
      return "failed";
    }
  }
};

// src/feedback.js
// Ce que le joueur ressent : secousse, PERFECT, nom d'étape, ondes autour de l'arène.

class FeedbackLayer {
  constructor(scaler) {
    this.scaler = scaler;
    this.clear();
  }

  clear() {
    this.popups = [];
    this.banner = null;
    this.shake = null;
    this.heat = 0;
    this.targetHeat = 0;
    this.heatColor = "#ffffff";
    this.shieldFill = 0;
    this.shieldShatteredAt = -Infinity;
  }

  // --- Déclencheurs ---------------------------------------------------------------

  hit(shape, color, perfectStreak) {
    this.heatColor = color;
    this.targetHeat = clamp(perfectStreak / 10, 0, 1);
    this.kick(shape.velocityX, shape.velocityY, 5);

    if (perfectStreak > 0) {
      this.popup(perfectStreak > 1 ? `PERFECT ×${perfectStreak}` : "PERFECT", color);
    }
  }

  // Toujours au même endroit, juste au-dessus de la règle : les icônes des coins
  // bougent, un mot posé près de l'impact finissait par en cacher une.
  popup(text, color) {
    this.popups = [{
      text,
      color,
      x: this.scaler.canvasWidth / 2,
      y: this.scaler.canvasHeight / 2 - this.scaler.y(44),
      startedAt: GameClock.now()
    }];
  }

  announce(title, hint = null) {
    this.banner = { title, hint, startedAt: GameClock.now(), durationMs: hint ? 2600 : 1700 };
  }

  // Petit recul dans le sens du tir : l'arène encaisse le coup.
  kick(directionX, directionY, strength) {
    if (PREFERS_REDUCED_MOTION) return;
    const length = Math.hypot(directionX, directionY) || 1;
    this.shake = {
      x: directionX / length,
      y: directionY / length,
      strength,
      durationMs: 160,
      isRattle: false,
      startedAt: GameClock.now()
    };
  }

  shatterShield() {
    this.shieldFill = 0;
    this.shieldShatteredAt = GameClock.now();
  }

  rattle() {
    if (PREFERS_REDUCED_MOTION) return;
    this.shake = { x: 1, y: 0.6, strength: 13, durationMs: 420, isRattle: true, startedAt: GameClock.now() };
  }

  // --- Rendu ------------------------------------------------------------------------

  getShakeOffset(currentTime) {
    if (!this.shake) return { x: 0, y: 0 };
    const { x, y, strength, durationMs, isRattle, startedAt } = this.shake;
    const progress = (currentTime - startedAt) / durationMs;
    if (progress >= 1) {
      this.shake = null;
      return { x: 0, y: 0 };
    }
    const decay = Math.pow(1 - progress, 2);
    const wave = isRattle ? Math.sin(progress * 38) : Math.sin(Math.min(progress * 5, 1) * Math.PI / 2);
    const amount = this.scaler.x(strength) * decay * wave;
    return { x: x * amount, y: y * amount };
  }

  update(deltaSeconds) {
    this.heat += (this.targetHeat - this.heat) * Math.min(deltaSeconds * 5, 1);
  }

  // La série de PERFECT réchauffe le fond de l'arène.
  drawHeat(context) {
    if (this.heat < 0.02) return;
    const { canvasWidth, canvasHeight, bleed } = this.scaler;
    const gradient = context.createRadialGradient(
      canvasWidth / 2, canvasHeight * 0.52, 0,
      canvasWidth / 2, canvasHeight * 0.52, canvasWidth * 0.6
    );
    gradient.addColorStop(0, this.heatColor);
    gradient.addColorStop(1, "rgba(0, 0, 0, 0)");
    context.save();
    context.globalAlpha = this.heat * 0.13;
    context.fillStyle = gradient;
    context.fillRect(-bleed, 0, canvasWidth + bleed * 2, canvasHeight);
    context.restore();
  }

  // Fin trait blanc à l'intérieur des murs : il se remplit à chaque PERFECT.
  // Boucle fermée = bouclier prêt. Il éclate vers l'extérieur quand il sert.
  drawShield(context, bounds, radius, currentTime) {
    const { run } = Meta;
    if (!run) return;
    const target = run.hasShield ? 1 : (run.perfectStreak % SHIELD_STREAK) / SHIELD_STREAK;
    this.shieldFill += (target - this.shieldFill) * 0.16;
    const inset = this.scaler.x(17);
    const width = bounds.right - bounds.left - inset * 2;
    const height = bounds.bottom - bounds.top - inset * 2;
    const corner = Math.max(radius - inset, 1);
    const trace = (grow) => {
      context.beginPath();
      context.roundRect(bounds.left + inset - grow, bounds.top + inset - grow, width + grow * 2, height + grow * 2, corner + grow);
    };

    context.save();
    context.lineCap = "round";
    context.strokeStyle = "#ffffff";
    context.shadowColor = "#ffffff";

    const shatter = (currentTime - this.shieldShatteredAt) / 480;
    if (shatter < 1) {
      context.globalAlpha = (1 - shatter) * 0.9;
      context.lineWidth = this.scaler.x(3);
      context.setLineDash([this.scaler.x(26), this.scaler.x(12 + 40 * shatter)]);
      trace(this.scaler.x(-60 * (1 - Math.pow(1 - shatter, 3))));
      context.stroke();
      context.setLineDash([]);
    }

    if (this.shieldFill > 0.01) {
      const perimeter = 2 * (width + height) - 8 * corner + 2 * Math.PI * corner;
      const isReady = run.hasShield;
      const pulse = isReady && !PREFERS_REDUCED_MOTION ? 0.12 * Math.sin(currentTime / 260) : 0;
      context.globalAlpha = isReady ? 0.8 + pulse : 0.34;
      context.lineWidth = this.scaler.x(isReady ? 3 : 2);
      context.shadowBlur = isReady ? this.scaler.x(12) : 0;
      if (this.shieldFill < 0.985) context.setLineDash([perimeter * this.shieldFill, perimeter]);
      trace(0);
      context.stroke();
    }
    context.restore();
  }

  drawBanner(context, currentTime) {
    if (!this.banner) return;
    const { title, hint, startedAt, durationMs } = this.banner;
    const elapsedMs = currentTime - startedAt;
    if (elapsedMs >= durationMs) {
      this.banner = null;
      return;
    }

    const enter = 1 - Math.pow(1 - Math.min(elapsedMs / 380, 1), 4);
    const leave = clamp((durationMs - elapsedMs) / 320, 0, 1);
    const centerX = this.scaler.canvasWidth / 2;

    context.save();
    context.globalAlpha = enter * leave;
    context.textAlign = "center";
    context.textBaseline = "middle";
    context.fillStyle = "#ffffff";
    context.shadowColor = "rgba(255, 255, 255, 0.7)";
    context.shadowBlur = this.scaler.x(18);
    // Les lettres se resserrent en arrivant, comme un néon qui se règle.
    const fontSize = title.length > 12 ? 30 : 44;
    const spacing = this.scaler.x(6 + 26 * (1 - enter));
    context.letterSpacing = `${spacing}px`;
    context.font = `800 ${this.scaler.text(fontSize)}px Orbitron`;
    context.fillText(title, centerX + spacing / 2, this.scaler.y(252));

    if (hint) {
      context.shadowBlur = 0;
      context.letterSpacing = "0px";
      context.fillStyle = "#c4cede";
      context.font = `400 ${this.scaler.text(21)}px Orbitron`;
      context.fillText(hint, centerX, this.scaler.y(302), this.scaler.x(430));
    }
    context.restore();
  }

  drawPopups(context, currentTime) {
    const durationMs = 620;
    this.popups = this.popups.filter((popup) => currentTime - popup.startedAt < durationMs);

    this.popups.forEach((popup) => {
      const progress = (currentTime - popup.startedAt) / durationMs;
      const eased = 1 - Math.pow(1 - progress, 4);
      context.save();
      context.globalAlpha = 1 - Math.pow(progress, 3);
      context.textAlign = "center";
      context.textBaseline = "middle";
      context.font = `800 ${this.scaler.text(24)}px Orbitron`;
      context.fillStyle = popup.color;
      context.shadowColor = popup.color;
      context.shadowBlur = this.scaler.x(16);
      context.fillText(popup.text, popup.x, popup.y - this.scaler.y(22 * eased));
      context.restore();
    });
  }
}

// Autour de l'arène (ordinateur, tablette) : chaque tir réussi envoie une onde néon
// qui a la forme de l'arène. Rien à dessiner quand l'arène remplit l'écran.
class Backdrop {
  constructor(canvas) {
    this.canvas = canvas;
    this.context = canvas.getContext("2d");
    this.ripples = [];
    this.arena = null;
    this.nextIdleAt = 0;
    this.idleIndex = 0;
  }

  resize(arenaRect) {
    this.arena = arenaRect;
    this.canvas.width = window.innerWidth;
    this.canvas.height = window.innerHeight;
    this.isUseful = arenaRect.left > 24;
  }

  ripple(color, strength = 1) {
    if (this.isUseful) this.ripples.push({ color, strength, startedAt: performance.now() });
  }

  draw(isIdle) {
    if (!this.isUseful) return;
    const currentTime = performance.now();

    if (isIdle && currentTime > this.nextIdleAt && !PREFERS_REDUCED_MOTION) {
      const colorId = AVAILABLE_COLOR_IDS[this.idleIndex % 4];
      this.ripple(NEON_COLORS[colorId], 0.55);
      this.idleIndex += 1;
      this.nextIdleAt = currentTime + 1500;
    }

    const { context, canvas, arena } = this;
    context.clearRect(0, 0, canvas.width, canvas.height);
    const reach = Math.max(arena.left, 200) * 1.05;
    const lifeMs = 2600;
    this.ripples = this.ripples.filter((ripple) => currentTime - ripple.startedAt < lifeMs);

    this.ripples.forEach((ripple) => {
      const progress = (currentTime - ripple.startedAt) / lifeMs;
      const distance = reach * (1 - Math.pow(1 - progress, 2.2));
      const alpha = Math.pow(1 - progress, 1.6) * ripple.strength;
      context.strokeStyle = ripple.color;
      context.beginPath();
      context.roundRect(
        arena.left - distance,
        arena.top - distance,
        arena.width + distance * 2,
        arena.height + distance * 2,
        arena.radius + distance
      );
      // Halo large et pâle, puis trait fin : moins cher qu'un shadowBlur plein écran.
      context.globalAlpha = alpha * 0.1;
      context.lineWidth = 16;
      context.stroke();
      context.globalAlpha = alpha * 0.55;
      context.lineWidth = 2;
      context.stroke();
    });
    context.globalAlpha = 1;
  }
}

// src/tutorial.js
// Toute première partie : les 4 premières formes attendent en l'air, une trace montre
// le bon coin, et un mauvais geste ne tue pas. On apprend COLOR puis SHAPE en jouant.
const TUTORIAL_LAST_SCORE = 4;

const Tutorial = {
  IMPULSE_MULTIPLIER: 0.73, // la forme s'arrête sous le mot COLOR / SHAPE, sans le cacher
  isActive: false,
  nudgedAt: -Infinity,

  start() {
    this.isActive = !Save.data.tutorialDone;
    this.nudgedAt = -Infinity;
  },

  update(score) {
    if (!this.isActive || score < TUTORIAL_LAST_SCORE) return;
    this.isActive = false;
    Save.data.tutorialDone = true;
    Save.write();
  },

  // La forme monte normalement, puis reste suspendue tant qu'elle n'est pas swipée.
  isHolding(shape) {
    return this.isActive && !shape.hasBeenThrown && shape.velocityY >= 0;
  },

  // Vrai si le geste vise le bon coin. Sinon on le refuse et la trace insiste.
  accepts(direction, receiver) {
    if (!this.isActive || !receiver) return true;
    const horizontalSide = direction.x < 0 ? "left" : "right";
    const verticalSide = direction.y < 0 ? "top" : "bottom";
    const isCorrect = receiver.horizontalSide === horizontalSide && receiver.verticalSide === verticalSide;
    if (!isCorrect) {
      this.nudgedAt = GameClock.now();
      SoundManager.playNudge();
    }
    return isCorrect;
  },

  draw(context, scaler, shape, target, ruleName, labelY, currentTime) {
    if (!this.isActive || !shape || shape.hasBeenThrown) return;
    const color = NEON_COLORS[shape.colorId];
    const sinceNudge = currentTime - this.nudgedAt;
    const isNudging = sinceNudge < 900;

    if (this.isHolding(shape)) {
      // Une bille lumineuse part de la forme vers le bon coin, en boucle.
      const progress = (currentTime % 1100) / 1100;
      const eased = 1 - Math.pow(1 - progress, 3);
      const startRatio = 0.16;
      const endRatio = 0.8;
      const pointAt = (ratio) => ({
        x: shape.x + (target.x - shape.x) * ratio,
        y: shape.y + (target.y - shape.y) * ratio
      });
      const start = pointAt(startRatio);
      const head = pointAt(startRatio + (endRatio - startRatio) * eased);

      context.save();
      context.globalAlpha = (1 - Math.pow(progress, 4)) * (isNudging ? 1 : 0.85);
      context.lineCap = "round";
      context.strokeStyle = "#ffffff";
      context.shadowColor = color;
      context.shadowBlur = scaler.x(18);
      context.lineWidth = scaler.x(isNudging ? 7 : 4);
      context.beginPath();
      context.moveTo(start.x, start.y);
      context.lineTo(head.x, head.y);
      context.stroke();
      context.beginPath();
      context.fillStyle = "#ffffff";
      context.arc(head.x, head.y, scaler.x(11), 0, Math.PI * 2);
      context.fill();
      context.restore();
    }

    context.save();
    context.textAlign = "center";
    context.textBaseline = "middle";
    context.fillStyle = "#ffffff";
    context.font = `600 ${scaler.text(23)}px Orbitron`;
    const text = ruleName === "COLOR" ? "Swipe to the same color" : "Now the same shape";
    context.fillText(text, scaler.canvasWidth / 2, labelY + scaler.y(56), scaler.x(430));
    context.restore();
  }
};

// src/ui.js
// Menus et écrans en HTML (accessibles au clavier). Le jeu lui-même reste dans le canvas.

const SPARK_ICON =
  '<svg class="spark" viewBox="0 0 16 16" aria-hidden="true"><path d="M8 .8 9.9 6.1 15.2 8 9.9 9.9 8 15.2 6.1 9.9.8 8 6.1 6.1z"/></svg>';

const STAR_ICON =
  '<svg class="star" viewBox="0 0 24 24" aria-hidden="true"><path d="m12 2.6 2.9 6 6.6.9-4.8 4.6 1.2 6.5-5.9-3.2-5.9 3.2 1.2-6.5L2.5 9.5l6.6-.9z"/></svg>';
const DAY_LETTERS = ["M", "T", "W", "T", "F", "S", "S"];

const Ui = {
  game: null,
  backdrop: null,
  retryMode: "classic",
  gameOverShownAt: 0,

  init(game) {
    this.game = game;
    this.backdrop = new Backdrop(document.querySelector("#backdrop"));
    this.dock = document.querySelector("#dock");
    this.keys = document.querySelector("#keys");
    this.gameOver = document.querySelector("#gameOver");
    this.pause = document.querySelector("#pause");
    this.panel = document.querySelector("#panel");
    this.usesMouse = window.matchMedia("(hover: hover) and (pointer: fine)").matches;

    document.addEventListener("click", () => SoundManager.unlock());
    // iOS coupe le son quand l'app passe en arrière-plan : seul un geste le relance.
    document.addEventListener("touchend", () => SoundManager.unlock());

    this.dock.addEventListener("click", (event) => {
      const button = event.target.closest("[data-panel]");
      if (button) this.openPanel(button.dataset.panel);
    });
    this.pause.addEventListener("click", () => this.game.resumeFromPause());
    this.gameOver.addEventListener("click", (event) => this.handleGameOverClick(event));
    this.panel.addEventListener("click", (event) => this.handlePanelClick(event));
    this.panel.addEventListener("input", (event) => this.handleVolume(event.target));
    // Un son au relâché : on règle les effets à l'oreille.
    this.panel.addEventListener("change", (event) => {
      if (event.target.dataset.volume === "soundVolume") SoundManager.playSuccess(1);
    });
    this.labelKeys();
  },

  // Les touches sont physiques : sur un clavier AZERTY, on affiche A et W.
  async labelKeys() {
    try {
      const layout = await navigator.keyboard.getLayoutMap();
      this.keys.querySelectorAll("[data-code]").forEach((key) => {
        key.textContent = (layout.get(key.dataset.code) || key.textContent).toUpperCase();
      });
    } catch {
      // Navigateur sans cette API : on garde les lettres QWERTY.
    }
  },

  layout(arena) {
    const style = document.documentElement.style;
    const sideSpace = arena.left;
    this.isWide = sideSpace >= 170;
    document.body.classList.toggle("is-wide", this.isWide);
    style.setProperty("--arena-left", `${arena.left}px`);
    style.setProperty("--arena-right", `${arena.left + arena.width}px`);
    style.setProperty("--arena-bottom", `${window.innerHeight - arena.top - arena.height}px`);
    style.setProperty("--arena-width", `${arena.width}px`);
    style.setProperty("--u", `${arena.scale}px`);
    this.backdrop.resize(arena);
    this.keys.hidden = !(this.isWide && this.usesMouse && this.game.isWaitingToStart());
  },

  get isPanelOpen() {
    return this.panel.open;
  },

  // --- Changements d'écran ----------------------------------------------------------

  hideAll() {
    this.dock.hidden = true;
    this.keys.hidden = true;
    this.gameOver.hidden = true;
    this.pause.hidden = true;
    if (this.panel.open) this.panel.close();
  },

  showHome() {
    this.hideAll();
    this.dock.hidden = false;
    // Premier lancement : rien ne distrait du jeu, les menus arrivent après la première partie.
    this.dock.classList.toggle("is-first-visit", Save.data.runs === 0);
    this.dock.classList.toggle("has-daily", Meta.dailyAttemptsLeft === DAILY_MAX_ATTEMPTS);
    this.keys.hidden = !(this.isWide && this.usesMouse);
  },

  showGame() {
    this.hideAll();
    document.activeElement?.blur?.();
  },

  showPause() {
    this.pause.hidden = false;
  },

  // Après un vrai essai de Daily, on enchaîne sur le suivant ; sans essai restant, sur l'entraînement.
  retry() {
    const isDaily = this.retryMode === "daily";
    const isPractice = isDaily && (this.summary?.daily?.isPractice || Meta.dailyAttemptsLeft === 0);
    this.game.reset(isDaily ? "daily" : "classic", isPractice);
  },

  // --- Fin de partie -------------------------------------------------------------------

  showGameOver(summary) {
    this.summary = summary;
    this.retryMode = summary.isDaily ? "daily" : "classic";
    this.gameOverShownAt = performance.now();
    if (summary.completedMissions.length || summary.daily?.reward) SoundManager.playReward();
    if (summary.isNewBest) Platform.celebrate();

    const { daily } = summary;
    this.gameOver.innerHTML = `
      <div class="game-over-content">
        <h2>${this.getGameOverTitle(summary)}</h2>
        <p class="score"><span>${summary.score}</span>${daily ? `<small>/${DAILY_LENGTH}</small>` : ""}</p>
        ${daily ? this.renderStars(daily.stars) : `<p class="versus">${this.getBestLine(summary)}</p>`}
        ${daily ? this.renderCells(daily.cells) : this.renderTrack(summary)}
        <ul class="gains">
          ${daily?.isPractice ? "" : `<li>${SPARK_ICON}<b>+${summary.sparks}</b> &nbsp;${summary.perfects} × PERFECT</li>`}
          ${daily ? `<li>${this.getDailyLine(daily)}</li>` : ""}
          ${summary.completedMissions.map((mission) => `<li class="is-done">Goal done: ${Meta.getMissionText(mission)}</li>`).join("")}
        </ul>
        <div class="actions">
          <button type="button" class="primary" data-action="retry">${this.getRetryLabel(summary)}</button>
          ${summary.canContinue ? `<button type="button" data-action="continue">Continue from ${summary.score} <span class="price">${SPARK_ICON}${CONTINUE_PRICE}</span></button>` : ""}
          ${daily?.isPractice && Meta.dailyAttemptsLeft > 0 ? `<button type="button" data-action="play-daily">Play for stars, ${this.countTries()}</button>` : ""}
          <div class="actions-row">
            <button type="button" data-action="home">Home</button>
            ${Platform.canShare && !daily?.isPractice ? '<button type="button" data-action="share">Share</button>' : ""}
          </div>
        </div>
      </div>`;
    this.gameOver.hidden = false;
    this.animateScore(summary.score);
  },

  getGameOverTitle({ isNewBest, daily }) {
    if (daily) {
      if (daily.isFlawless) return "Flawless";
      if (daily.isCleared) return "Daily cleared";
      if (daily.isPractice) return "Practice";
      return isNewBest ? "Best try today" : "Daily";
    }
    return isNewBest ? "New best" : "Game over";
  },

  // Une phrase sur la suite : le but le plus proche.
  getDailyLine({ isCleared, isFlawless, stars, isPractice }) {
    if (isFlawless) return "30 PERFECT out of 30. Nothing left to prove";
    if (isCleared) return "Next goal: 30 PERFECT";
    const missing = (stars + 1) * DAILY_ACT_LENGTH - this.summary.score;
    return `${missing} more for star ${stars + 1}${isPractice ? ", when it counts" : ""}`;
  },

  renderStars(count) {
    return `<p class="stars" aria-label="${count} of 3 stars">${[0, 1, 2].map((index) => (index < count ? STAR_ICON.replace('"star"', '"star is-won"') : STAR_ICON)).join("")}</p>`;
  },

  // Le parcours, par lignes de 10 : vert = PERFECT, jaune = réussi, rouge = raté.
  renderCells(cells, length = DAILY_LENGTH) {
    return `<div class="cells" aria-hidden="true">${Array.from({ length }, (_, index) => `<i class="${cells[index] ?? ""}" style="--i:${index}"></i>`).join("")}</div>`;
  },

  countTries() {
    const left = Meta.dailyAttemptsLeft;
    return `${left} ${left === 1 ? "try" : "tries"} left`;
  },

  getBestLine({ score, best, previousBest, isNewBest }) {
    const challengeScore = Platform.challengeScore;
    if (this.retryMode === "classic" && challengeScore > 0) {
      return score > challengeScore ? `You beat your friend's ${challengeScore}` : `${challengeScore - score + 1} more to beat your friend`;
    }
    if (isNewBest) return previousBest > 0 ? `${score - previousBest} more than before` : "Your first record";
    const missing = best - score;
    if (missing === 0) return `You tied your best`;
    return missing <= 5 ? `Best ${best}. So close` : `Best ${best}`;
  },

  // La route vers la prochaine étape.
  renderTrack({ score }) {
    const { startScore, nextScore } = Progression.getStage(score);
    return `
      <div class="track"><i style="--fill:${((score - startScore) / (nextScore - startScore)).toFixed(3)}"></i></div>
      <p class="track-label">${Progression.getStage(nextScore).name} in ${nextScore - score}</p>`;
  },

  getRetryLabel({ daily }) {
    if (!daily) return "Play again";
    if (daily.isPractice) return "Practice again";
    return Meta.dailyAttemptsLeft > 0 ? `Try again, ${this.countTries()}` : "Practice this one";
  },

  animateScore(score) {
    const element = this.gameOver.querySelector(".score span");
    if (PREFERS_REDUCED_MOTION || score < 3) return;
    const startedAt = performance.now();
    const step = () => {
      const progress = Math.min((performance.now() - startedAt) / 520, 1);
      element.textContent = Math.round(score * (1 - Math.pow(1 - progress, 3)));
      if (progress < 1 && element.isConnected) requestAnimationFrame(step);
    };
    step();
  },

  // Un tap n'importe où relance. Les 300 premières ms sont ignorées : le doigt
  // qui jouait encore ne doit pas choisir à la place du joueur.
  handleGameOverClick(event) {
    if (performance.now() - this.gameOverShownAt < GAME_CONFIG.gameOverTapGuardMs) return;
    const action = event.target.closest("[data-action]")?.dataset.action ?? "retry";

    if (action === "share") {
      this.share(event.target.closest("button"));
    } else if (action === "home") {
      this.game.showWaitingScreen();
    } else if (action === "continue") {
      this.game.continueRun();
    } else if (action === "play-daily") {
      this.game.reset("daily");
    } else {
      this.retry();
    }
  },

  async share(button) {
    const isDaily = this.panel.open || this.summary.isDaily;
    const result = await Platform.share(isDaily ? this.getDailyShareText() : this.getScoreShareText());
    const label = { shared: "Shared", copied: "Copied", failed: "Can't copy here" }[result];
    if (label) button.textContent = label;
  },

  getScoreShareText() {
    const { score } = this.summary;
    return `I scored ${score} in NEON SWIPE. Can you beat me? ${Platform.getShareUrl(score)}`.trim();
  },

  // Comme la grille de Wordle : on voit la partie, sans rien dévoiler.
  getDailyShareText() {
    const { daily } = Save.data;
    const squares = { p: "🟩", h: "🟨", x: "🟥" };
    const rows = [0, 1, 2]
      .map((act) => Array.from({ length: DAILY_ACT_LENGTH }, (_, index) => squares[daily.cells[act * DAILY_ACT_LENGTH + index]] ?? "⬛").join(""))
      .filter((row, act) => act === 0 || daily.best >= act * DAILY_ACT_LENGTH);
    return [
      `NEON SWIPE Daily ${Days.number(daily.key)}: ${Progression.getDailyTwist(daily.key).name}`,
      `${"⭐".repeat(daily.stars)} ${daily.best}/${DAILY_LENGTH}`.trim(),
      ...rows,
      Platform.getShareUrl(0)
    ].filter(Boolean).join("\n");
  },

  // --- Panneaux -----------------------------------------------------------------------------

  openPanel(name) {
    this.panelName = name;
    this.renderPanel();
    if (this.panel.open) return;
    this.panel.showModal();
    // Sinon le navigateur entoure le bouton de fermeture dès l'ouverture.
    this.panel.focus();
  },

  renderPanel() {
    const render = {
      daily: () => this.renderDaily(),
      goals: () => this.renderGoals(),
      styles: () => this.renderStyles(),
      options: () => this.renderOptions()
    }[this.panelName];

    this.panel.innerHTML = `
      <button type="button" class="close" data-action="close" aria-label="Close">
        <svg viewBox="0 0 24 24" aria-hidden="true"><path d="m6 6 12 12M18 6 6 18"/></svg>
      </button>
      ${render()}`;
  },

  renderWallet() {
    return `<p class="wallet">${SPARK_ICON}<b>${Save.data.sparks}</b> sparks</p>`;
  },

  renderDaily() {
    const daily = Meta.refreshDaily();
    const { twist, finale } = Progression.getDailyCourse(daily.key);
    const left = Meta.dailyAttemptsLeft;
    const acts = [twist.hint, "The colors move too", finale ? `Everything moves, plus ${finale.name}` : "Everything moves"];

    return `
      <h2>Daily ${Days.number(daily.key)}: ${twist.name}</h2>
      <p class="lead">30 shapes, the same for everyone. Reach the end.</p>
      ${this.renderWeek(daily)}
      <ul class="rows acts">
        ${acts.map((text, index) => `
          <li class="${index < daily.stars ? "is-won" : ""}">
            ${STAR_ICON}
            <div><p>${text}</p>${this.renderCells(daily.cells.slice(index * DAILY_ACT_LENGTH, (index + 1) * DAILY_ACT_LENGTH), DAILY_ACT_LENGTH)}</div>
            <span class="price">${index < daily.stars ? "Won" : `${SPARK_ICON}${DAILY_STAR_REWARDS[index]}`}</span>
          </li>`).join("")}
      </ul>
      <p class="note">${daily.attempts > 0 ? `Best try ${daily.best}/${DAILY_LENGTH}, ${daily.perfects} PERFECT. ` : ""}${left > 0 ? "Practice is free. Only your tries count." : `Next daily in ${this.formatWait(Days.msUntilTomorrow())}.`}</p>
      <div class="actions">
        ${left > 0 ? `<button type="button" class="primary" data-action="play-daily">Play, ${this.countTries()}</button>` : ""}
        <div class="actions-row">
          <button type="button" data-action="practice-daily">Practice</button>
          ${daily.attempts > 0 && Platform.canShare ? '<button type="button" data-action="share">Share</button>' : ""}
        </div>
      </div>`;
  },

  // La semaine, du lundi (facile) au dimanche (deux effets à la fois).
  renderWeek(daily) {
    const days = Days.week(daily.key).map((key, index) => {
      const stars = daily.starsByDay[key] ?? 0;
      return `<li class="${key === daily.key ? "is-today" : ""}" aria-label="${stars} stars"><b>${DAY_LETTERS[index]}</b><span>${[0, 1, 2].map((star) => `<i class="${star < stars ? "is-won" : ""}"></i>`).join("")}</span></li>`;
    });
    return `
      <ol class="week">${days.join("")}</ol>
      <p class="week-label">Easy on Monday, brutal on Sunday.${daily.streak > 1 ? ` ${daily.streak} days in a row.` : ""}</p>`;
  },

  formatWait(ms) {
    const minutes = Math.ceil(ms / 60000);
    return minutes >= 60 ? `${Math.floor(minutes / 60)} h ${minutes % 60} min` : `${minutes} min`;
  },

  renderGoals() {
    const { missions, best, runs, shapes, perfects } = Save.data;
    return `
      <h2>Goals</h2>
      ${this.renderWallet()}
      <ul class="rows">
        ${missions.active.map((mission) => `
          <li>
            <span>${Meta.getMissionText(mission)} <small>${mission.progress} / ${mission.target}</small>
              <progress max="${mission.target}" value="${mission.progress}"></progress>
            </span>
            <span class="price">${SPARK_ICON}${mission.reward}</span>
          </li>`).join("")}
      </ul>
      <p class="note">PERFECT: swipe as soon as the shape appears. ${SHIELD_STREAK} in a row give you a shield.</p>
      <dl class="stats">
        <div><dt>Best</dt><dd>${best}</dd></div>
        <div><dt>Runs</dt><dd>${runs}</dd></div>
        <div><dt>Shapes</dt><dd>${shapes}</dd></div>
        <div><dt>Perfect</dt><dd>${perfects}</dd></div>
      </dl>`;
  },

  renderStyles() {
    return `
      <h2>Styles</h2>
      ${this.renderWallet()}
      <ul class="rows styles">
        ${THEMES.map((theme) => {
          const isCurrent = theme.id === Themes.current.id;
          const isOwned = Themes.isOwned(theme);
          const canBuy = Save.data.sparks >= theme.price;
          const label = isCurrent ? "In use" : isOwned ? "Use" : `${SPARK_ICON}${theme.price}`;
          return `
          <li>
            <button type="button" data-action="style" data-id="${theme.id}" ${isCurrent ? 'aria-current="true"' : ""} ${!isOwned && !canBuy ? "disabled" : ""}>
              <svg class="swatch" viewBox="0 0 48 48" aria-hidden="true">
                <path stroke="${theme.green}" d="M24 5h-6A13 13 0 0 0 5 18v6"/><path stroke="${theme.red}" d="M24 5h6a13 13 0 0 1 13 13v6"/>
                <path stroke="${theme.blue}" d="M5 24v6a13 13 0 0 0 13 13h6"/><path stroke="${theme.yellow}" d="M43 24v6a13 13 0 0 1-13 13h-6"/>
              </svg>
              <span>${theme.name}${theme.note ? `<small>${theme.note}</small>` : ""}</span>
              <span class="price">${label}</span>
            </button>
          </li>`;
        }).join("")}
      </ul>`;
  },

  renderOptions() {
    const { settings } = Save.data;
    const hasVibration = "vibrate" in navigator && !this.usesMouse;
    return `
      <h2>Options</h2>
      <ul class="rows">
        ${[["soundVolume", "Sound effects"], ["musicVolume", "Music"]].map(([key, label]) => `
          <li><label class="volume">
            <span>${label}</span>
            <input type="range" min="0" max="100" step="5" value="${Math.round(settings[key] * 100)}" data-volume="${key}" style="--level:${Math.round(settings[key] * 100)}%">
          </label></li>`).join("")}
        ${hasVibration ? `
          <li><button type="button" role="switch" aria-checked="${settings.vibration}" data-action="toggle" data-id="vibration">
            <span>Vibration</span><i class="switch"></i>
          </button></li>` : ""}
        <li><button type="button" data-action="tutorial"><span>Replay the tutorial</span></button></li>
      </ul>`;
  },

  handleVolume(input) {
    if (!input.dataset.volume) return;
    Save.data.settings[input.dataset.volume] = input.value / 100;
    input.style.setProperty("--level", `${input.value}%`);
    Save.write();
    SoundManager.applySettings();
  },

  handlePanelClick(event) {
    // Clic sur le fond assombri = hors du panneau.
    if (event.target === this.panel) {
      const box = this.panel.getBoundingClientRect();
      const isInside =
        event.clientX >= box.left && event.clientX <= box.right &&
        event.clientY >= box.top && event.clientY <= box.bottom;
      if (!isInside && event.detail > 0) this.panel.close();
      return;
    }

    const button = event.target.closest("[data-action]");
    if (!button) return;
    const { action, id } = button.dataset;

    if (action === "close") this.panel.close();
    if (action === "play-daily") this.game.reset("daily");
    if (action === "practice-daily") this.game.reset("daily", true);
    if (action === "share") this.share(button);
    if (action === "tutorial") {
      Save.data.tutorialDone = false;
      this.game.reset();
    }
    if (action === "toggle") {
      Save.data.settings[id] = !Save.data.settings[id];
      Save.write();
      if (id === "vibration") Haptics.play(30);
      this.refreshPanel(button);
    }
    if (action === "style") {
      const theme = THEMES.find((candidate) => candidate.id === id);
      if (Themes.isOwned(theme) ? Themes.select(theme) : Themes.buy(theme)) SoundManager.playReward();
      this.refreshPanel(button);
    }
  },

  // Redessine le panneau sans perdre le défilement ni le focus clavier.
  refreshPanel(button) {
    const { scrollTop } = this.panel;
    const { action, id } = button.dataset;
    this.renderPanel();
    this.panel.scrollTop = scrollTop;
    this.panel.querySelector(`[data-action="${action}"][data-id="${id}"]`)?.focus();
  }
};

// sketch.js
// Neon Swipe Arena
// -----------------
// Le jeu est volontairement en JavaScript pur : pas de librairie, pas de build.
// Toute la logique importante est rangee en classes pour faciliter l'ajout de modes.

const canvasElement = document.querySelector("#gameCanvas");
const drawingContext = canvasElement.getContext("2d");

const GAME_CONFIG = {
  designWidth: 540,
  designHeight: 960,
  maxResponsiveDesignHeight: 1080,
  maxCanvasCssWidth: 540,
  gravity: 1450, // 1450
  spawnImpulse: -1300, // -1120
  minSwipeDistance: 10,
  swipeTriggerDistance: 30, // distance de glisse qui lance la forme sans attendre le relâché
  minThrowForce: 1800,
  maxThrowForce: 2400,
  upwardThrowBoost: 330,
  shapeRadius: 34,
  shapeSwipeHitboxMultiplier: 2.2,
  multiShapeSpawnDelayMs: 250,
  multiShapeGravityMultiplier: 0.75,
  multiShapeMinHorizontalSpacing: 110,
  multiShapeHorizontalImpulse: 200,
  burstShapeCount: 3,
  burstSecondShapeDelayMs: 400,
  burstThirdShapeDelayMs: 800,
  burstWaitingOpacity: 0.20,
  twinHorizontalOffset: 105,
  twinWaitingOpacity: 0.20,
  revealShuffleIntervalMs: 80,
  revealApexVelocityThreshold: 0,
  revealLockFlashDurationMs: 120,
  revealLockGlowMultiplier: 1.5,
  spawnSquashStretchDurationMs: 350,
  spawnHaloAnimationDurationMs: 430,
  spawnHaloMaxMultiplier: 3.0,
  spawnTrailDurationMs: 600,
  spawnTrailCopies: 3,
  spawnTrailSpacing: 25,
  spawnTrailMaxOpacity: 0.7,
  swipeStretchDurationMs: 120,
  swipeStretchAmount: 1.6,
  swipeTrailDurationMs: 200,
  swipeTrailCopies: 4,
  swipeTrailSpacing: 20,
  swipeTrailMaxOpacity: 0.25,
  swipeHaloDurationMs: 170,
  swipeHaloMaxMultiplier: 2.2,
  ruleTransitionFeedbackDurationMs: 650,
  receiverPermutationDurationMs: 280,
  receiverHitFeedbackDurationMs: 180,
  receiverHitThicknessMultiplier: 1.65,
  receiverIconHitThicknessMultiplier: 2,
  receiverHitHaloMultiplier: 4.8,
  receiverIconHitHaloMultiplier: 5.2,
  impactRingDurationMs: 180,
  impactRingStartRadius: 12,
  impactRingEndRadius: 85,
  impactRingMaxOpacity: 0.85,
  impactRingLineWidth: 4,
  sideEntryHeightRatio: 0.58,
  sideEntryHorizontalImpulse: 460,
  sideEntryUpwardImpulse: -920,
  movingReceiverSpeed: 90,
  movingGapSpawnOffset: 42,
  movingGapEntryImpulse: 460,
  movingReceiverIconInset: 72,
  movingBottomSpawnSafetyMargin: 14,
  bottomCornerSpawnInset: 105,
  bottomCornerSpawnHorizontalImpulse: 110,
  movingBottomSpawnHorizontalImpulse: 110,
  movingBottomSpawnCenterZoneWidth: 90,
  modifierIntroDurationMs: 2000,
  modifierIntroEffectDelayMs: 200,
  shapeRotationIntervalMs: 1000,
  shapeRotationDurationMs: 180,
  receiverRotationIntervalMs: 1000,
  receiverRotationDurationMs: 180,
  blinkVisibleDurationMs: 800,
  blinkNeutralDurationMs: 800,
  pulseCycleDurationMs: 2000,
  pulseMinLengthMultiplier: 0.4, // à 0.02, même un tir parfait passait à travers (tools/playtest.mjs)
  waveCycleDurationMs: 3200,
  waveMinLengthMultiplier: 0.02,
  flowCycleDurationMs: 6000,
  flowMinLengthMultiplier: 0.02,
  // Réglés avec tools/human.mjs : un joueur normal doit avoir le temps de lire puis viser.
  pendulumCycleDurationMs: 5600,
  wideReceiverTrackLength: 230, // murs de PENDULUM
  scatterReceiverTrackLength: 320, // murs de SCATTER : ils sautent n'importe où, il faut une cible large
  twinGravityMultiplier: 0.6, // deux formes à jouer : elles flottent plus longtemps
  revealFallGravityMultiplier: 0.45, // la vraie forme n'apparaît qu'au sommet
  arenaBleed: 60, // marge de dessin à gauche et à droite, pour que le halo ne soit pas coupé
  tapThrowMinDistance: 90, // un tap plus loin que ça de la forme la lance vers ce point
  scatterMinGap: 45,
  scatterPlacementAttempts: 100,
  voidSpawnChance: 0.25,
  topSpawnGravityMultiplier: 0.65,
  gameOverHoldDurationMs: 250,
  victoryDurationMs: 1300, // le temps de voir les gerbes
  deathRevealDurationMs: 900, // remplace le hold quand on montre la cause de la mort
  gameOverTapGuardMs: 300, // taps ignorés après le hold, pour ne pas relancer par erreur
  gameOverTransitionDurationMs: 700,
  shortReceiverTrackLength: 160
};

// Horloge du jeu : s'arrête pendant la pause (app en arrière-plan),
// pour que chutes, effets et timers de spawn reprennent là où ils étaient.
const GameClock = {
  pausedTotalMs: 0,
  pausedAt: null,
  timers: new Map(),
  nextTimerId: 1,

  now() {
    const realNow = performance.now();
    const currentPauseMs = this.pausedAt === null ? 0 : realNow - this.pausedAt;
    return realNow - this.pausedTotalMs - currentPauseMs;
  },

  get isPaused() {
    return this.pausedAt !== null;
  },

  pause() {
    if (this.pausedAt === null) this.pausedAt = performance.now();
  },

  resume() {
    if (this.pausedAt === null) return;
    this.pausedTotalMs += performance.now() - this.pausedAt;
    this.pausedAt = null;
  },

  setTimeout(callback, delayMs = 0) {
    const timerId = this.nextTimerId++;
    this.timers.set(timerId, { fireAt: this.now() + delayMs, callback });
    return timerId;
  },

  clearTimeout(timerId) {
    this.timers.delete(timerId);
  },

  // Appelé à chaque frame par la boucle de jeu.
  tick() {
    if (this.isPaused) return;
    const currentTime = this.now();
    [...this.timers].forEach(([timerId, timer]) => {
      if (timer.fireAt > currentTime || !this.timers.has(timerId)) return;
      this.timers.delete(timerId);
      timer.callback();
    });
  }
};

// Test : http://…/?start=70 démarre chaque partie à ce score (le best n'est alors pas sauvegardé).
// Rien n'est sauvegardé pendant un test.
const TEST_START_SCORE = (() => {
  const value = Number.parseInt(new URLSearchParams(window.location.search).get("start"), 10);
  return Number.isFinite(value) && value > 0 ? value : 0;
})();

const DEFAULT_COLOR_LAYOUT = {
  topLeft: "green",
  topRight: "red",
  bottomLeft: "blue",
  bottomRight: "yellow"
};

const DEFAULT_SHAPE_LAYOUT = {
  topLeft: "triangle",
  topRight: "star",
  bottomLeft: "square",
  bottomRight: "circle"
};


// Modifié par Themes.apply() ; toujours lu au moment de dessiner.
const NEON_COLORS = {
  green: "#4dff88",
  red: "#ff4560",
  blue: "#4da6ff",
  yellow: "#efff2e",

  pink: "#ff2bda",
  purple: "#9a4dff",
  white: "#ffffff"
};

const NEUTRAL_RECEIVER_VISUALS = {
  railColor: "rgba(190, 204, 220, 0.72)",
  iconColor: "rgba(205, 216, 230, 0.78)",
  railOpacityMultiplier: 0.55,
  iconOpacityMultiplier: 0.62,
  glowMultiplier: 0.34
};

const RECEIVER_DEFINITIONS = [
  { id: "topLeft", horizontalSide: "left", verticalSide: "top" },
  { id: "topRight", horizontalSide: "right", verticalSide: "top" },
  { id: "bottomLeft", horizontalSide: "left", verticalSide: "bottom" },
  { id: "bottomRight", horizontalSide: "right", verticalSide: "bottom" }
];

const CLOCKWISE_RECEIVER_ROTATION_BY_POSITION_ID = {
  topLeft: "topRight",
  topRight: "bottomRight",
  bottomRight: "bottomLeft",
  bottomLeft: "topLeft"
};

const AVAILABLE_SHAPES = ["circle", "square", "triangle", "star"];
const AVAILABLE_COLOR_IDS = ["red", "yellow", "green", "blue"];
const VOID_SHAPES = ["hexagon", "diamond", "rectangle"];
const VOID_COLOR_IDS = ["pink", "purple", "white"];
const RECEIVER_PERMUTATION_MODES = ["none", "color", "shape", "both"];
const SPAWN_MODES = ["bottom", "bottomCorners", "top", "side"];
const RECEIVER_ROTATION_MODES = ["none", "color", "shape", "both", "rule"];
const RULE_SEQUENCE_MODE_NAMES = ["none", "easy", "medium", "hard", "veryHard"];
const RULE_SEQUENCE_MODES = {
  none: null,
  easy: { minAnswers: 2, maxAnswers: 4 },
  medium: { minAnswers: 2, maxAnswers: 3 },
  hard: { minAnswers: 1, maxAnswers: 3 },
  veryHard: { minAnswers: 1, maxAnswers: 2 }
};

const RULE_SEQUENCE_PHASES = [
  { startScore: 0, mode: "none" },
  { startScore: 4, mode: "easy" },
  { startScore: 24, mode: "medium" },
  { startScore: 44, mode: "hard" },
  { startScore: 64, mode: "veryHard" }
];

function getRuleSequenceModeForScore(score) {
  return [...RULE_SEQUENCE_PHASES]
    .reverse()
    .find((phase) => score >= phase.startScore)
    ?.mode || "none";
}

const GRAVITY_DIFFICULTIES = {
  easy: {
    upwardGravityMultiplier: 0.85,
    downwardGravityMultiplier: 0.85
  },

  medium: {
    upwardGravityMultiplier: 1,
    downwardGravityMultiplier: 1
  },

  hard: {
    upwardGravityMultiplier: 1.5,
    downwardGravityMultiplier: 1.5
  },

  veryHard: {
    upwardGravityMultiplier: 2.5,
    downwardGravityMultiplier: 1.5
  }
};

const DEFAULT_MODIFIERS = {
  blink: false,
  pulse: false,
  wave: false,
  flow: false,
  flowDirection: "clockwise",
  pendulum: false,
  scatter: false,
  burst: false,
  burstCount: 3,
  twin: false,
  reveal: false,
  spawn: "bottom",
  randomSpawn: false,
  slide: false,
  slideDirection: "clockwise",
  shortReceivers: false,
  permutation: "none",
  permutationFrequency: "none",
  rotation: "none",
  shapeSwipe: false,
  multiShapeCount: 1,
  rhythmDifficulty: "easy",
  fallDifficulty: "normal",
  void: false
};

const GAME_PHASES = [
  { level: 1, ruleName: "COLOR", startScore: 0 },
  { level: 2, ruleName: "SHAPE", startScore: 2 },

  { level: 3, ruleName: "COLOR", startScore: 4 },
  { level: 4, ruleName: "COLOR", startScore: 6 },
  { level: 5, ruleName: "COLOR", startScore: 8 },
  { level: 6, ruleName: "COLOR", startScore: 10 },
  { level: 7, ruleName: "COLOR", startScore: 12 },
  { level: 8, ruleName: "COLOR", startScore: 14 },
  { level: 9, ruleName: "COLOR", startScore: 16 },
  { level: 10, ruleName: "COLOR", startScore: 22 },
  { level: 11, ruleName: "COLOR", startScore: 26 },
  { level: 12, ruleName: "COLOR", startScore: 28 },
  { level: 13, ruleName: "COLOR", startScore: 30 },
  { level: 14, ruleName: "COLOR", startScore: 32 },
  { level: 15, ruleName: "COLOR", startScore: 39 },
  { level: 16, ruleName: "COLOR", startScore: 40 },
  { level: 17, ruleName: "COLOR", startScore: 50 },
  { level: 18, ruleName: "COLOR", startScore: 54 },
  { level: 19, ruleName: "COLOR", startScore: 59 },
  // Base coins courts + slide ; les formes arrivent en rafale par les trous du bas.
  { level: 20, ruleName: "COLOR", startScore: 65 }, // coins courts seuls : adaptation
  { level: 21, ruleName: "COLOR", startScore: 71 }, // burst de 2
  { level: 22, ruleName: "COLOR", startScore: 81 }, // burst de 3
];


const LEVEL_MODIFIERS = {
  1: {},
  2: {},
  3: { permutation: "color", permutationFrequency: "once" },
  4: { permutation: "color", permutationFrequency: "once" },
  5: { permutation: "shape", permutationFrequency: "once" },
  6: { permutation: "both", permutationFrequency: "once", },
  7: { permutation: "color", permutationFrequency: "each", fallDifficulty: "medium", },
  8: { permutation: "shape", permutationFrequency: "each", fallDifficulty: "medium", },
  9: { permutation: "both", permutationFrequency: "each", fallDifficulty: "medium", },
  10: { slide: true, fallDifficulty: "medium", },
  11: { permutation: "both", permutationFrequency: "once", slide: true, fallDifficulty: "medium", },
  12: { permutation: "both", permutationFrequency: "once", slide: true, fallDifficulty: "medium", rhythmDifficulty: "medium", },
  13: { permutation: "both", permutationFrequency: "each", slide: true, fallDifficulty: "medium", rhythmDifficulty: "medium", },
  14: { slideDirection: "counterClockwise", permutation: "both", permutationFrequency: "each", slide: true, fallDifficulty: "medium", rhythmDifficulty: "medium", },
  15: { permutation: "both", permutationFrequency: "once", slide: true, fallDifficulty: "medium", rhythmDifficulty: "medium", },
  16: { flow: true, fallDifficulty: "medium", rhythmDifficulty: "medium", },
  17: { permutation: "color", permutationFrequency: "each", flow: true, fallDifficulty: "medium", rhythmDifficulty: "medium", },
  18: { permutation: "shape", permutationFrequency: "each", flow: true, fallDifficulty: "medium", rhythmDifficulty: "medium", },
  19: { permutation: "both", permutationFrequency: "each", flow: true, fallDifficulty: "medium", rhythmDifficulty: "hard", },
  // 20 : coins courts + slide seuls (temps d'adaptation).
  // 21-22 : même base, formes en rafale qui sortent par les trous du bas.
  20: { shortReceivers: true, slide: true, slideDirection: "clockwise", fallDifficulty: "medium", rhythmDifficulty: "hard", },
  21: { shortReceivers: true, slide: true, slideDirection: "clockwise", fallDifficulty: "medium", rhythmDifficulty: "hard", burst: true, burstCount: 2, },
  22: { shortReceivers: true, slide: true, slideDirection: "clockwise", fallDifficulty: "medium", rhythmDifficulty: "hard", burst: true, burstCount: 3, },
};

const RHYTHM_DIFFICULTIES = {
  easy: {
    trigger: "afterResolution",
    startDelayMs: 50,
    minDelayMs: 0,
    progressionPerScore: 4
  },
  medium: {
    trigger: "afterSwipe",
    startDelayMs: 200,
    minDelayMs: 50,
    progressionPerScore: 3
  },
  hard: {
    trigger: "afterSwipe",
    startDelayMs: 0,
    minDelayMs: 0,
    progressionPerScore: 0
  }
};

function getModifiersForLevel(level) {
  return Progression.getModifiers(level);
}

function getRhythmConfig(rhythmDifficulty) {
  return RHYTHM_DIFFICULTIES[rhythmDifficulty] || RHYTHM_DIFFICULTIES.easy;
}

function getGravityDifficultyConfig(fallDifficulty) {
  return GRAVITY_DIFFICULTIES[fallDifficulty] || GRAVITY_DIFFICULTIES.medium;
}

function getRhythmDelayMs(score, rhythmDifficulty) {
  const rhythmConfig = getRhythmConfig(rhythmDifficulty);

  return Math.max(
    rhythmConfig.startDelayMs -
    Math.max(score - 4, 0) * rhythmConfig.progressionPerScore,
    rhythmConfig.minDelayMs
  );
}

function usesColorPermutation(permutationMode) {
  return permutationMode === "color" || permutationMode === "both";
}

function usesShapePermutation(permutationMode) {
  return permutationMode === "shape" || permutationMode === "both";
}

function usesAnyPermutation(permutationMode) {
  return RECEIVER_PERMUTATION_MODES.includes(permutationMode) && permutationMode !== "none";
}

function usesColorRotation(rotationMode, ruleName) {
  return (
    rotationMode === "color" ||
    rotationMode === "both" ||
    (rotationMode === "rule" && ruleName === "COLOR")
  );
}

function usesShapeRotation(rotationMode, ruleName) {
  return (
    rotationMode === "shape" ||
    rotationMode === "both" ||
    (rotationMode === "rule" && ruleName === "SHAPE")
  );
}

function usesAnyRotation(rotationMode) {
  return RECEIVER_ROTATION_MODES.includes(rotationMode) && rotationMode !== "none";
}

const KEYBOARD_TARGETS = {
  ArrowUp: "up",
  ArrowDown: "down",
  ArrowLeft: "left",
  ArrowRight: "right",
  KeyW: "up",
  KeyS: "down",
  KeyA: "left",
  KeyD: "right",
  KeyQ: "topLeft",
  KeyE: "topRight",
  KeyZ: "bottomLeft",
  KeyC: "bottomRight",
  Numpad7: "topLeft",
  Numpad9: "topRight",
  Numpad1: "bottomLeft",
  Numpad3: "bottomRight"
};

class GeometryScaler {
  constructor(designWidth, designHeight, maxDesignHeight = designHeight) {
    this.designWidth = designWidth;
    this.baseDesignHeight = designHeight;
    this.maxDesignHeight = maxDesignHeight;
    this.designHeight = designHeight;
    this.canvasWidth = designWidth;
    this.canvasHeight = designHeight;
    this.scale = 1;
    this.bleed = 0;
  }

  get minDesignHeight() {
    return this.baseDesignHeight;
  }

  get maxLogicalHeight() {
    return this.maxDesignHeight;
  }

  getLogicalHeightForCssSize(cssWidth, cssHeight) {
    if (!cssWidth || !cssHeight) return this.baseDesignHeight;

    return clamp(
      cssHeight / (cssWidth / this.designWidth),
      this.minDesignHeight,
      this.maxLogicalHeight
    );
  }

  getCssSizeForViewport(viewportWidth, viewportHeight, maxCssWidth) {
    const safeViewportWidth = Math.max(viewportWidth || this.designWidth, 1);
    const safeViewportHeight = Math.max(viewportHeight || this.baseDesignHeight, 1);
    const maxWidth = maxCssWidth || this.designWidth;

    let cssWidth = Math.min(safeViewportWidth, maxWidth);
    let logicalHeight = this.getLogicalHeightForCssSize(cssWidth, safeViewportHeight);
    let cssHeight = cssWidth * (logicalHeight / this.designWidth);

    if (cssHeight > safeViewportHeight) {
      cssHeight = safeViewportHeight;
      cssWidth = cssHeight * (this.designWidth / logicalHeight);
      logicalHeight = this.getLogicalHeightForCssSize(cssWidth, cssHeight);
    }

    return {
      width: cssWidth,
      height: cssHeight,
      logicalHeight
    };
  }

  // `bleed` : pixels CSS ajoutés à gauche et à droite de l'arène, pour le halo.
  updateFromCanvas(canvas, cssSize, bleed, pixelRatio) {
    canvas.style.width = `${cssSize.width + bleed * 2}px`;
    canvas.style.height = `${cssSize.height}px`;
    canvas.width = Math.round((cssSize.width + bleed * 2) * pixelRatio);
    canvas.height = Math.round(cssSize.height * pixelRatio);

    this.bleed = bleed;
    this.canvasWidth = cssSize.width;
    this.canvasHeight = cssSize.height;
    this.scale = cssSize.width / this.designWidth;
    this.designHeight = this.getLogicalHeightForCssSize(cssSize.width, cssSize.height);
  }

  x(designValue) {
    return designValue * this.scale;
  }

  y(designValue) {
    return designValue * this.scale;
  }

  // Taille de texte : jamais sous 11 px réels, même dans une petite fenêtre.
  text(designValue) {
    return Math.max(designValue * this.scale, 11);
  }

  point(designX, designY) {
    return {
      x: this.x(designX),
      y: this.y(designY)
    };
  }
}

class SwipeGesture {
  constructor(pointerId, startPoint) {
    this.pointerId = pointerId;
    this.startX = startPoint.x;
    this.startY = startPoint.y;
    this.currentX = startPoint.x;
    this.currentY = startPoint.y;
    this.startedAt = GameClock.now();
  }

  update(currentPoint) {
    this.currentX = currentPoint.x;
    this.currentY = currentPoint.y;
  }

  get deltaX() {
    return this.currentX - this.startX;
  }

  get deltaY() {
    return this.currentY - this.startY;
  }

  get distance() {
    return Math.hypot(this.deltaX, this.deltaY);
  }

  get durationMs() {
    return Math.max(GameClock.now() - this.startedAt, 1);
  }
}

class FallingShape {
  constructor({ x, y, radius, colorId, shapeName, velocityX = 0, velocityY, state = "active", isVoid = false }) {
    this.x = x;
    this.y = y;
    this.radius = radius;
    this.colorId = colorId;
    this.shapeName = shapeName;
    this.velocityX = velocityX;
    this.velocityY = velocityY;
    this.state = state;
    this.isVoid = isVoid;
    this.hasBeenThrown = false;
    this.createdAt = GameClock.now();
    this.spawnAnimationStartedAt = null;
    this.readyAt = null;
    this.reactionMs = Infinity;
    this.swipeAnimationStartedAt = null;
    this.isRevealShape = false;
    this.isRevealLocked = false;
    this.revealDisplayShapeName = null;
    this.revealDisplayColorId = null;
    this.revealLastShuffleAt = 0;
    this.revealLockedAt = null;
  }

  update(deltaSeconds, upwardGravity, downwardGravity) {
    const previousVelocityY = this.velocityY;

    const gravity =
      this.velocityY < 0
        ? upwardGravity
        : downwardGravity;

    this.velocityY += gravity * deltaSeconds;
    this.velocityX *= Math.pow(0.996, deltaSeconds * 60);
    this.x += this.velocityX * deltaSeconds;
    this.y += this.velocityY * deltaSeconds;

    this.updateRevealState(
      previousVelocityY,
      GameClock.now()
    );
  }

  throwToward(direction, force, shouldLockAfterThrow) {
    const length = Math.hypot(direction.x, direction.y) || 1;
    this.velocityX = (direction.x / length) * force;
    this.velocityY = (direction.y / length) * force;
    // Un deuxième geste en vol peut corriger la trajectoire, pas gagner un PERFECT.
    if (!this.hasBeenThrown) {
      this.reactionMs = this.readyAt === null ? 0 : GameClock.now() - this.readyAt;
    }
    this.hasBeenThrown = true;
    this.swipeAnimationStartedAt = GameClock.now();

    if (shouldLockAfterThrow) {
      this.state = "launched";
    }
  }

  isBelowScreen(canvasHeight, extraMargin) {
    const hasBeenVisibleLongEnough = GameClock.now() - this.createdAt > 500;
    return hasBeenVisibleLongEnough && this.y - this.radius > canvasHeight + extraMargin;
  }

  getSpawnRenderScale(currentTime) {
    if (this.spawnAnimationStartedAt === null) {
      return {
        scaleX: 1,
        scaleY: 1
      };
    }
    const elapsedMs = currentTime - this.spawnAnimationStartedAt;

    if (elapsedMs >= GAME_CONFIG.spawnSquashStretchDurationMs) {
      return {
        scaleX: 1,
        scaleY: 1
      };
    }

    const scaleKeyframes = [
      { timeMs: 0, scaleX: 1.85, scaleY: 0.30 },
      { timeMs: 100, scaleX: 0.52, scaleY: 1.90 },
      { timeMs: 230, scaleX: 1.22, scaleY: 0.82 },
      { timeMs: GAME_CONFIG.spawnSquashStretchDurationMs, scaleX: 1, scaleY: 1 }
    ];

    const nextKeyframeIndex = scaleKeyframes.findIndex((keyframe) => elapsedMs <= keyframe.timeMs);
    const nextKeyframe = scaleKeyframes[nextKeyframeIndex];
    const previousKeyframe = scaleKeyframes[Math.max(nextKeyframeIndex - 1, 0)];
    const segmentDurationMs = nextKeyframe.timeMs - previousKeyframe.timeMs || 1;
    const segmentProgress = clamp((elapsedMs - previousKeyframe.timeMs) / segmentDurationMs, 0, 1);

    let easedProgress;

    if (previousKeyframe.timeMs === 0) {
      // Squash -> Stretch : départ rapide, arrivée plus douce
      easedProgress = 1 - Math.pow(1 - segmentProgress, 3);
    } else if (nextKeyframe.timeMs === GAME_CONFIG.spawnSquashStretchDurationMs) {
      // Dernier rebond -> normal : stabilisation douce
      easedProgress =
        segmentProgress < 0.5
          ? 2 * segmentProgress * segmentProgress
          : 1 - Math.pow(-2 * segmentProgress + 2, 2) / 2;
    } else {
      // Stretch -> rebond inverse : ralentit en arrivant
      easedProgress = 1 - Math.pow(1 - segmentProgress, 2);
    }

    return {
      scaleX: previousKeyframe.scaleX + (nextKeyframe.scaleX - previousKeyframe.scaleX) * easedProgress,
      scaleY: previousKeyframe.scaleY + (nextKeyframe.scaleY - previousKeyframe.scaleY) * easedProgress
    };
  }

  getSpawnHaloMultiplier(currentTime) {
    if (this.spawnAnimationStartedAt === null) {
      return 1;
    }

    const elapsedMs = currentTime - this.spawnAnimationStartedAt;

    if (elapsedMs >= GAME_CONFIG.spawnHaloAnimationDurationMs) {
      return 1;
    }

    // Le halo monte très vite pendant le stretch.
    if (elapsedMs <= 100) {
      const progress = elapsedMs / 100;

      return 1 + (GAME_CONFIG.spawnHaloMaxMultiplier - 1) * progress;
    }

    // Puis il redescend plus lentement et continue légèrement
    // après la fin du squash & stretch.
    const returnProgress = clamp(
      (elapsedMs - 100) /
      (GAME_CONFIG.spawnHaloAnimationDurationMs - 100),
      0,
      1
    );

    return (
      GAME_CONFIG.spawnHaloMaxMultiplier -
      (GAME_CONFIG.spawnHaloMaxMultiplier - 1) * returnProgress
    );
  }

  getSpawnTrailStrength(currentTime) {
    if (
      this.spawnAnimationStartedAt === null ||
      this.hasBeenThrown
    ) {
      return 0;
    }

    const elapsedMs = currentTime - this.spawnAnimationStartedAt;

    if (elapsedMs >= GAME_CONFIG.spawnTrailDurationMs) {
      return 0;
    }

    const progress = clamp(
      elapsedMs / GAME_CONFIG.spawnTrailDurationMs,
      0,
      1
    );

    // Forte au début puis disparaît progressivement.
    return 1 - progress;
  }

  getSwipeRenderScale(currentTime) {
    if (this.swipeAnimationStartedAt === null) {
      return {
        scaleAlongMovement: 1,
        scalePerpendicular: 1
      };
    }

    const elapsedMs =
      currentTime - this.swipeAnimationStartedAt;

    if (elapsedMs >= GAME_CONFIG.swipeStretchDurationMs) {
      return {
        scaleAlongMovement: 1,
        scalePerpendicular: 1
      };
    }

    const progress = clamp(
      elapsedMs / GAME_CONFIG.swipeStretchDurationMs,
      0,
      1
    );

    const easedProgress =
      1 - Math.pow(1 - progress, 3);

    return {
      scaleAlongMovement:
        GAME_CONFIG.swipeStretchAmount -
        (GAME_CONFIG.swipeStretchAmount - 1) *
        easedProgress,

      scalePerpendicular:
        1 / (
          GAME_CONFIG.swipeStretchAmount -
          (GAME_CONFIG.swipeStretchAmount - 1) *
          easedProgress
        )
    };
  }

  getSwipeHaloMultiplier(currentTime) {
    if (this.swipeAnimationStartedAt === null) {
      return 1;
    }

    const elapsedMs =
      currentTime - this.swipeAnimationStartedAt;

    if (elapsedMs >= GAME_CONFIG.swipeHaloDurationMs) {
      return 1;
    }

    const progress = clamp(
      elapsedMs / GAME_CONFIG.swipeHaloDurationMs,
      0,
      1
    );

    return (
      GAME_CONFIG.swipeHaloMaxMultiplier -
      (GAME_CONFIG.swipeHaloMaxMultiplier - 1) *
      progress
    );
  }

  getSwipeTrailStrength(currentTime) {
    if (
      this.swipeAnimationStartedAt === null ||
      !this.hasBeenThrown
    ) {
      return 0;
    }

    const elapsedMs =
      currentTime - this.swipeAnimationStartedAt;

    if (elapsedMs >= GAME_CONFIG.swipeTrailDurationMs) {
      return 0;
    }

    const progress = clamp(
      elapsedMs / GAME_CONFIG.swipeTrailDurationMs,
      0,
      1
    );

    return 1 - progress;
  }

  enableReveal(currentTime) {
    this.isRevealShape = true;
    this.isRevealLocked = false;
    this.revealDisplayShapeName = getRandomItemExcept(
      AVAILABLE_SHAPES,
      this.shapeName
    );

    this.revealDisplayColorId = getRandomItemExcept(
      AVAILABLE_COLOR_IDS,
      this.colorId
    );
    this.revealLastShuffleAt = currentTime;
    this.revealLockedAt = null;
  }

  updateRevealState(previousVelocityY, currentTime) {
    if (!this.isRevealShape || this.isRevealLocked) return;

    if (
      previousVelocityY < GAME_CONFIG.revealApexVelocityThreshold &&
      this.velocityY >= GAME_CONFIG.revealApexVelocityThreshold
    ) {
      this.lockReveal(currentTime);
      return;
    }

    if (currentTime - this.revealLastShuffleAt < GAME_CONFIG.revealShuffleIntervalMs) return;

    this.revealDisplayShapeName = getRandomItemExcept(
      AVAILABLE_SHAPES,
      this.revealDisplayShapeName
    );

    this.revealDisplayColorId = getRandomItemExcept(
      AVAILABLE_COLOR_IDS,
      this.revealDisplayColorId
    );

    this.revealLastShuffleAt = currentTime;
  }

  lockReveal(currentTime) {
    this.isRevealLocked = true;
    this.revealDisplayShapeName = this.shapeName;
    this.revealDisplayColorId = this.colorId;
    this.revealLockedAt = currentTime;
  }

  getRenderIdentity() {
    if (this.isRevealShape && !this.isRevealLocked) {
      return {
        shapeName: this.revealDisplayShapeName || this.shapeName,
        colorId: this.revealDisplayColorId || this.colorId
      };
    }

    return {
      shapeName: this.shapeName,
      colorId: this.colorId
    };
  }

  getRevealGlowMultiplier(currentTime) {
    if (!this.isRevealShape || !this.isRevealLocked || this.revealLockedAt === null) {
      return 1;
    }

    const elapsedMs = currentTime - this.revealLockedAt;

    if (elapsedMs >= GAME_CONFIG.revealLockFlashDurationMs) {
      return 1;
    }

    const progress = clamp(
      elapsedMs / GAME_CONFIG.revealLockFlashDurationMs,
      0,
      1
    );

    return (
      GAME_CONFIG.revealLockGlowMultiplier -
      (GAME_CONFIG.revealLockGlowMultiplier - 1) * progress
    );
  }

  get canReceiveSwipe() {
    if (this.isRevealShape && !this.isRevealLocked) {
      return false;
    }

    return this.state === "active";
  }

  get canHitReceiver() {
    return this.hasBeenThrown && this.state !== "resolved";
  }
}

class Particle {
  constructor(x, y, velocityX, velocityY, color, lifeSeconds) {
    this.x = x;
    this.y = y;
    this.velocityX = velocityX;
    this.velocityY = velocityY;
    this.color = color;
    this.lifeSeconds = lifeSeconds;
    this.maxLifeSeconds = lifeSeconds;
  }

  update(deltaSeconds) {
    this.lifeSeconds -= deltaSeconds;
    this.x += this.velocityX * deltaSeconds;
    this.y += this.velocityY * deltaSeconds;
    const friction = Math.pow(0.96, deltaSeconds * 60);
    this.velocityX *= friction;
    this.velocityY *= friction;
  }

  get isAlive() {
    return this.lifeSeconds > 0;
  }

  get alpha() {
    return Math.max(this.lifeSeconds / this.maxLifeSeconds, 0);
  }
}

class ImpactRing {
  constructor(x, y, color, startedAt) {
    this.x = x;
    this.y = y;
    this.color = color;
    this.startedAt = startedAt;
  }

  getProgress(currentTime) {
    return clamp(
      (currentTime - this.startedAt) /
      GAME_CONFIG.impactRingDurationMs,
      0,
      1
    );
  }

  get isAlive() {
    return (
      GameClock.now() - this.startedAt <
      GAME_CONFIG.impactRingDurationMs
    );
  }
}


class ParticleSystem {
  constructor(scaler) {
    this.scaler = scaler;
    this.particles = [];
    this.impactRings = [];
  }

  clear() {
    this.particles = [];
    this.impactRings = [];
  }

  createBurst(x, y, color, isSuccess) {
    const particleCount = 22;
    const lifeSeconds = isSuccess ? 0.5 : 0.32;

    for (let index = 0; index < particleCount; index += 1) {
      const angle = Math.random() * Math.PI * 2;
      const speed = this.scaler.x(isSuccess ? 160 + Math.random() * 260 : 90 + Math.random() * 120);

      this.particles.push(new Particle(
        x,
        y,
        Math.cos(angle) * speed,
        Math.sin(angle) * speed,
        color,
        lifeSeconds
      ));
    }
  }

  createImpactRing(x, y, color) {
    this.impactRings.push(
      new ImpactRing(
        x,
        y,
        color,
        GameClock.now()
      )
    );
  }

  update(deltaSeconds) {
    this.particles.forEach((particle) => particle.update(deltaSeconds));
    this.particles = this.particles.filter((particle) => particle.isAlive);
    this.impactRings = this.impactRings.filter((ring) => ring.isAlive);
  }

  draw(context) {

    const currentTime = GameClock.now();

    this.impactRings.forEach((ring) => {
      const progress =
        ring.getProgress(currentTime);

      const easedProgress =
        1 - Math.pow(1 - progress, 3);

      const radius =
        this.scaler.x(
          GAME_CONFIG.impactRingStartRadius +
          (
            GAME_CONFIG.impactRingEndRadius -
            GAME_CONFIG.impactRingStartRadius
          ) *
          easedProgress
        );

      const opacity =
        GAME_CONFIG.impactRingMaxOpacity *
        (1 - progress);

      context.save();

      context.globalAlpha = opacity;
      context.strokeStyle = ring.color;
      context.shadowColor = ring.color;
      context.shadowBlur = this.scaler.x(18);

      context.lineWidth =
        this.scaler.x(
          GAME_CONFIG.impactRingLineWidth
        ) *
        (1 - progress * 0.55);

      context.beginPath();

      context.arc(
        ring.x,
        ring.y,
        radius,
        0,
        Math.PI * 2
      );

      context.stroke();
      context.restore();
    });

    this.particles.forEach((particle) => {
      context.save();
      context.globalAlpha = particle.alpha;
      context.fillStyle = particle.color;
      context.shadowColor = particle.color;
      context.shadowBlur = this.scaler.x(14);
      context.beginPath();
      context.arc(particle.x, particle.y, this.scaler.x(2.3), 0, Math.PI * 2);
      context.fill();
      context.restore();
    });
  }
}



class Arena {
  constructor(scaler, receiverDefinitions) {
    this.scaler = scaler;
    this.receivers = receiverDefinitions;

    // Les valeurs sont exprimees dans la taille de reference 540x960.
    this.layout = {
      outerX: 2,
      outerY: 52,
      outerWidth: 536,
      outerHeight: 906,
      innerX: 66,
      innerY: 152,
      innerWidth: 408,
      innerHeight: 730,
      railSize: 48,
      cornerRadius: 150
    };
  }

  findReceiverById(receiverId) {
    return this.receivers.find((receiver) => receiver.id === receiverId);
  }

  findReceiverByCurrentShape(shapeName, currentPhase) {
    return this.receivers.find((receiver) => this.getReceiverShapeName(receiver, currentPhase) === shapeName);
  }

  findReceiverByCurrentColor(colorId, currentPhase) {
    return this.receivers.find((receiver) => this.getReceiverColorId(receiver, currentPhase) === colorId);
  }

  getReceiverShapeName(receiver, currentPhase) {
    return currentPhase.receiverShapesByPositionId[receiver.id];
  }

  getReceiverColorId(receiver, currentPhase) {
    return currentPhase.receiverColorsByPositionId[receiver.id];
  }

  getReceiverNeonColor(receiver, currentPhase) {
    return NEON_COLORS[this.getReceiverColorId(receiver, currentPhase)];
  }

  findReceiverHitByShape(fallingShape, currentPhase, modifierVisualState = null) {
    if (!fallingShape.canHitReceiver) return null;

    const collisionRadius = fallingShape.radius * 0.55;
    return this.receivers.find((receiver) => {
      return this.getReceiverHitAreas(receiver, currentPhase, modifierVisualState).some((hitArea) => {
        return this.circleOverlapsRect(fallingShape.x, fallingShape.y, collisionRadius, hitArea);
      });
    });
  }

  getReceiverAimPoint(receiver) {
    const scaledLayout = this.getScaledLayout();
    const aimX = receiver.horizontalSide === "left"
      ? scaledLayout.outerX + scaledLayout.railSize * 0.72
      : scaledLayout.outerX + scaledLayout.outerWidth - scaledLayout.railSize * 0.72;
    const aimY = receiver.verticalSide === "top"
      ? scaledLayout.outerY + scaledLayout.railSize * 0.72
      : scaledLayout.outerY + scaledLayout.outerHeight - scaledLayout.railSize * 0.72;

    return { x: aimX, y: aimY };
  }

  getScaledLayout() {
    const layout = this.layout;

    return {
      outerX: this.scaler.x(layout.outerX),
      outerY: this.scaler.y(layout.outerY),
      outerWidth: this.scaler.x(layout.outerWidth),

      outerHeight: this.scaler.y(
        this.scaler.designHeight - 54
      ),

      innerX: this.scaler.x(layout.innerX),
      innerY: this.scaler.y(layout.innerY),
      innerWidth: this.scaler.x(layout.innerWidth),

      innerHeight: this.scaler.y(
        this.scaler.designHeight - 230
      ),

      railSize: this.scaler.x(layout.railSize),
      cornerRadius: this.scaler.x(layout.cornerRadius)
    };
  }

  getReceiverHitAreas(receiver, currentPhase, modifierVisualState = null) {
    return this.getReceiverTrackHitAreas(receiver, currentPhase, modifierVisualState);
  }

  getOuterTrackBounds() {
    const layout = this.getScaledLayout();
    return {
      left: layout.outerX + layout.railSize / 2,
      top: layout.outerY + layout.railSize / 2,
      right: layout.outerX + layout.outerWidth - layout.railSize / 2,
      bottom: layout.outerY + layout.outerHeight - layout.railSize / 2
    };
  }

  getRoundedTrackRadius() {
    const layout = this.getScaledLayout();
    const bounds = this.getOuterTrackBounds();
    const maxRadius = Math.min(
      (bounds.right - bounds.left) / 2,
      (bounds.bottom - bounds.top) / 2
    );

    return Math.min(
      Math.max(layout.cornerRadius - layout.railSize / 2, 0),
      maxRadius
    );
  }

  getRoundedTrackPieces() {
    const bounds = this.getOuterTrackBounds();
    const radius = this.getRoundedTrackRadius();
    const middleX = (bounds.left + bounds.right) / 2;
    const middleY = (bounds.top + bounds.bottom) / 2;
    const topRightCenter = { x: bounds.right - radius, y: bounds.top + radius };
    const bottomRightCenter = { x: bounds.right - radius, y: bounds.bottom - radius };
    const bottomLeftCenter = { x: bounds.left + radius, y: bounds.bottom - radius };
    const topLeftCenter = { x: bounds.left + radius, y: bounds.top + radius };

    return [
      {
        type: "line",
        side: "top",
        start: { x: middleX, y: bounds.top },
        end: { x: bounds.right - radius, y: bounds.top }
      },
      {
        type: "arc",
        side: "topRightArc",
        center: topRightCenter,
        radius,
        startAngle: -Math.PI / 2,
        endAngle: 0
      },
      {
        type: "line",
        side: "right",
        start: { x: bounds.right, y: bounds.top + radius },
        end: { x: bounds.right, y: middleY }
      },
      {
        type: "line",
        side: "right",
        start: { x: bounds.right, y: middleY },
        end: { x: bounds.right, y: bounds.bottom - radius }
      },
      {
        type: "arc",
        side: "bottomRightArc",
        center: bottomRightCenter,
        radius,
        startAngle: 0,
        endAngle: Math.PI / 2
      },
      {
        type: "line",
        side: "bottom",
        start: { x: bounds.right - radius, y: bounds.bottom },
        end: { x: middleX, y: bounds.bottom }
      },
      {
        type: "line",
        side: "bottom",
        start: { x: middleX, y: bounds.bottom },
        end: { x: bounds.left + radius, y: bounds.bottom }
      },
      {
        type: "arc",
        side: "bottomLeftArc",
        center: bottomLeftCenter,
        radius,
        startAngle: Math.PI / 2,
        endAngle: Math.PI
      },
      {
        type: "line",
        side: "left",
        start: { x: bounds.left, y: bounds.bottom - radius },
        end: { x: bounds.left, y: middleY }
      },
      {
        type: "line",
        side: "left",
        start: { x: bounds.left, y: middleY },
        end: { x: bounds.left, y: bounds.top + radius }
      },
      {
        type: "arc",
        side: "topLeftArc",
        center: topLeftCenter,
        radius,
        startAngle: Math.PI,
        endAngle: Math.PI * 1.5
      },
      {
        type: "line",
        side: "top",
        start: { x: bounds.left + radius, y: bounds.top },
        end: { x: middleX, y: bounds.top }
      }
    ].map((piece) => ({
      ...piece,
      length: this.getRoundedTrackPieceLength(piece)
    }));
  }

  getRoundedTrackPieceLength(piece) {
    if (piece.type === "arc") {
      return Math.abs(piece.endAngle - piece.startAngle) * piece.radius;
    }

    return Math.hypot(
      piece.end.x - piece.start.x,
      piece.end.y - piece.start.y
    );
  }

  getRoundedTrackPerimeterLength() {
    return this.getRoundedTrackPieces().reduce(
      (totalLength, piece) => totalLength + piece.length,
      0
    );
  }

  getOuterTrackPerimeterLength() {
    return this.getRoundedTrackPerimeterLength();
  }

  normalizeOuterTrackDistance(distance) {
    const perimeterLength = this.getRoundedTrackPerimeterLength();
    return ((distance % perimeterLength) + perimeterLength) % perimeterLength;
  }

  getPointOnRoundedTrack(distance) {
    const pieces = this.getRoundedTrackPieces();
    let normalizedDistance = this.normalizeOuterTrackDistance(distance);

    for (const piece of pieces) {
      if (normalizedDistance <= piece.length || piece === pieces[pieces.length - 1]) {
        return this.getPointOnRoundedTrackPiece(piece, normalizedDistance);
      }

      normalizedDistance -= piece.length;
    }

    return this.getPointOnRoundedTrackPiece(pieces[0], 0);
  }

  getPointOnRoundedTrackPiece(piece, distanceOnPiece) {
    const safeLength = piece.length || 1;
    const progress = clamp(distanceOnPiece / safeLength, 0, 1);

    if (piece.type === "arc") {
      const angle = piece.startAngle + (piece.endAngle - piece.startAngle) * progress;
      const radiusX = Math.cos(angle);
      const radiusY = Math.sin(angle);

      return {
        x: piece.center.x + radiusX * piece.radius,
        y: piece.center.y + radiusY * piece.radius,
        tangentX: -radiusY,
        tangentY: radiusX,
        inwardNormalX: -radiusX,
        inwardNormalY: -radiusY,
        side: piece.side
      };
    }

    const deltaX = piece.end.x - piece.start.x;
    const deltaY = piece.end.y - piece.start.y;
    const tangentLength = Math.hypot(deltaX, deltaY) || 1;
    const tangentX = deltaX / tangentLength;
    const tangentY = deltaY / tangentLength;

    return {
      x: piece.start.x + deltaX * progress,
      y: piece.start.y + deltaY * progress,
      tangentX,
      tangentY,
      inwardNormalX: -tangentY,
      inwardNormalY: tangentX,
      side: piece.side
    };
  }

  getPointOnOuterTrack(distance) {
    return this.getPointOnRoundedTrack(distance);
  }

  getRoundedTrackSegments(startDistance, length) {
    const segments = [];
    const layout = this.getScaledLayout();
    const segmentLength = Math.max(layout.railSize / 4, this.scaler.x(8));
    const segmentCount = Math.max(Math.ceil(length / segmentLength), 1);
    let previousPoint = this.getPointOnRoundedTrack(startDistance);

    for (let index = 1; index <= segmentCount; index += 1) {
      const currentDistance = startDistance + (length * index) / segmentCount;
      const currentPoint = this.getPointOnRoundedTrack(currentDistance);

      segments.push({
        start: previousPoint,
        end: currentPoint,
        side: previousPoint.side
      });

      previousPoint = currentPoint;
    }

    return segments;
  }

  getTrackSegmentsOnOuterPerimeter(startDistance, length) {
    return this.getRoundedTrackSegments(startDistance, length);
  }

  getReceiverTrackLength(isShortReceiver, modifierVisualState = null) {
    const pulseAdjustedLength = this.getReceiverPulseAdjustedTrackLength(
      isShortReceiver,
      modifierVisualState
    );
    const waveMultiplier = modifierVisualState?.flow
      ? 1
      : modifierVisualState?.wave?.lengthMultiplier ?? 1;

    return pulseAdjustedLength * waveMultiplier;
  }

  getReceiverBaseTrackLength(isShortReceiver) {
    if (isShortReceiver) {
      return this.scaler.x(GAME_CONFIG.shortReceiverTrackLength);
    }

    return this.getLongReceiverTrackLength();
  }

  getReceiverPulseAdjustedTrackLength(isShortReceiver, modifierVisualState = null) {
    const baseLength = this.getReceiverBaseTrackLength(isShortReceiver);
    const pulseMultiplier = modifierVisualState?.pulse?.lengthMultiplier ?? 1;

    return baseLength * pulseMultiplier;
  }

  getLongReceiverTrackLength() {
    return this.getRoundedTrackPerimeterLength() / this.receivers.length;
  }

  getReceiverBaseDistance(receiver) {
    const quarterLength = this.getRoundedTrackPerimeterLength() / this.receivers.length;
    const baseDistanceByReceiverId = {
      topRight: 0,
      bottomRight: quarterLength,
      bottomLeft: quarterLength * 2,
      topLeft: quarterLength * 3
    };

    return baseDistanceByReceiverId[receiver.id] || 0;
  }

  getReceiverTrackStartDistance(receiver, modifierVisualState = null) {
    return this.getReceiverVisibleTrackState(receiver, modifierVisualState).startDistance;
  }

  getReceiverVisibleTrackState(receiver, modifierVisualState = null) {
    const receiverModifierState = this.getReceiverModifierState(modifierVisualState);
    const movingOffset =
      receiverModifierState.isSliding || modifierVisualState?.flow
        ? receiverModifierState.movingOffset
        : 0;
    const baseLength = this.getReceiverBaseTrackLength(receiverModifierState.isShort);
    const pulseAdjustedLength = this.getReceiverPulseAdjustedTrackLength(
      receiverModifierState.isShort,
      modifierVisualState
    );
    const baseStartDistance = this.getReceiverBaseDistance(receiver) + movingOffset;

    if (modifierVisualState?.scatter) {
      return this.getReceiverScatterTrackState(
        receiver,
        modifierVisualState.scatter
      );
    }

    if (modifierVisualState?.pendulum) {
      return this.getReceiverPendulumTrackState(
        receiver,
        modifierVisualState.pendulum
      );
    }

    const pulseCenteringOffset = (baseLength - pulseAdjustedLength) / 2;
    const pulseAdjustedStartDistance = baseStartDistance + pulseCenteringOffset;

    if (modifierVisualState?.flow) {
      return this.getReceiverFlowTrackState(
        pulseAdjustedStartDistance,
        pulseAdjustedLength,
        modifierVisualState.flow
      );
    }

    const currentLength = this.getReceiverTrackLength(
      receiverModifierState.isShort,
      modifierVisualState
    );
    const waveStartOffset = modifierVisualState?.wave?.anchorSide === "end"
      ? pulseAdjustedLength - currentLength
      : 0;
    const startDistance = pulseAdjustedStartDistance + waveStartOffset;
    const iconDistance = modifierVisualState?.wave
      ? (modifierVisualState.wave.iconEdge === "start"
        ? startDistance
        : startDistance + currentLength)
      : startDistance + currentLength / 2;

    return {
      startDistance,
      length: currentLength,
      iconDistance,
      iconVisible: !modifierVisualState?.wave || modifierVisualState.wave.iconVisible,
      trackVisible: true
    };
  }

  getReceiverFlowTrackState(startDistance, baseLength, flowVisualState) {
    const quarterLength =
      this.getRoundedTrackPerimeterLength() /
      this.receivers.length;

    const directionMultiplier =
      flowVisualState.direction ===
        "counterClockwise"
        ? -1
        : 1;

    const cycleOffset =
      flowVisualState.cycleIndex *
      quarterLength *
      directionMultiplier;

    const logicalStartDistance =
      startDistance + cycleOffset;

    const minLength =
      this.scaler.x(
        GAME_CONFIG.shortReceiverTrackLength
      );

    const isContracting =
      flowVisualState.progress < 0.5;

    const phaseProgress =
      isContracting
        ? flowVisualState.progress / 0.5
        : (flowVisualState.progress - 0.5) / 0.5;

    const easedProgress =
      (1 - Math.cos(phaseProgress * Math.PI)) / 2;


    const visibleLength =
      isContracting
        ? baseLength -
        (baseLength - minLength) *
        easedProgress
        : minLength +
        (baseLength - minLength) *
        easedProgress;


    let flowStartDistance;

    if (directionMultiplier === 1) {

      // CLOCKWISE
      if (isContracting) {
        flowStartDistance =
          logicalStartDistance +
          (baseLength - visibleLength);
      } else {
        flowStartDistance =
          logicalStartDistance +
          (baseLength - minLength) +
          minLength * easedProgress;
      }

    } else {

      // COUNTER CLOCKWISE
      if (isContracting) {
        flowStartDistance =
          logicalStartDistance;
      } else {
        flowStartDistance =
          logicalStartDistance -
          minLength * easedProgress;
      }
    }


    const iconDistance =
      flowStartDistance +
      visibleLength / 2;


    return {
      startDistance: flowStartDistance,
      length: visibleLength,
      iconDistance,
      iconVisible: true,
      trackVisible: true
    };
  }

  getReceiverScatterTrackState(receiver, scatterVisualState) {
    const receiverLength = this.scaler.x(GAME_CONFIG.scatterReceiverTrackLength);
    const startDistance = scatterVisualState.positionsByReceiverId?.[receiver.id];

    return {
      startDistance: typeof startDistance === "number"
        ? startDistance
        : this.getReceiverBaseDistance(receiver),
      length: receiverLength,
      iconDistance: (typeof startDistance === "number"
        ? startDistance
        : this.getReceiverBaseDistance(receiver)) + receiverLength / 2,
      iconVisible: true,
      trackVisible: true
    };
  }

  getReceiverPendulumTrackState(receiver, pendulumVisualState) {
    const bounds = this.getOuterTrackBounds();
    const receiverLength = this.scaler.x(
      GAME_CONFIG.wideReceiverTrackLength
    );

    const horizontalTravelDistance =
      (bounds.right - bounds.left) - receiverLength;

    const middleX =
      (bounds.left + bounds.right) / 2;

    const middleY =
      (bounds.top + bounds.bottom) / 2;

    const progress =
      pendulumVisualState.progress;

    const side =
      this.getReceiverPendulumSide(receiver);

    if (side === "top") {
      const centerX =
        bounds.left +
        receiverLength / 2 +
        horizontalTravelDistance * progress;

      return {
        side,
        start: {
          x: centerX - receiverLength / 2,
          y: bounds.top
        },
        end: {
          x: centerX + receiverLength / 2,
          y: bounds.top
        },
        iconPoint: {
          x: centerX,
          y:
            bounds.top +
            this.scaler.x(
              GAME_CONFIG.movingReceiverIconInset
            )
        },
        iconVisible: true,
        trackVisible: true
      };
    }

    if (side === "bottom") {
      const centerX =
        bounds.left +
        receiverLength / 2 +
        horizontalTravelDistance *
        (1 - progress);

      return {
        side,
        start: {
          x: centerX - receiverLength / 2,
          y: bounds.bottom
        },
        end: {
          x: centerX + receiverLength / 2,
          y: bounds.bottom
        },
        iconPoint: {
          x: centerX,
          y:
            bounds.bottom -
            this.scaler.x(
              GAME_CONFIG.movingReceiverIconInset
            )
        },
        iconVisible: true,
        trackVisible: true
      };
    }

    const verticalMinCenter =
      middleY - horizontalTravelDistance / 2;

    const verticalMaxCenter =
      middleY + horizontalTravelDistance / 2;

    if (side === "right") {
      const centerY =
        verticalMinCenter +
        (verticalMaxCenter - verticalMinCenter) *
        progress;

      return {
        side,
        start: {
          x: bounds.right,
          y: centerY - receiverLength / 2
        },
        end: {
          x: bounds.right,
          y: centerY + receiverLength / 2
        },
        iconPoint: {
          x:
            bounds.right -
            this.scaler.x(
              GAME_CONFIG.movingReceiverIconInset
            ),
          y: centerY
        },
        iconVisible: true,
        trackVisible: true
      };
    }

    const centerY =
      verticalMinCenter +
      (verticalMaxCenter - verticalMinCenter) *
      (1 - progress);

    return {
      side,
      start: {
        x: bounds.left,
        y: centerY - receiverLength / 2
      },
      end: {
        x: bounds.left,
        y: centerY + receiverLength / 2
      },
      iconPoint: {
        x:
          bounds.left +
          this.scaler.x(
            GAME_CONFIG.movingReceiverIconInset
          ),
        y: centerY
      },
      iconVisible: true,
      trackVisible: true
    };
  }


  getReceiverPendulumSide(receiver) {
    const sideByReceiverId = {
      topRight: "top",
      bottomRight: "right",
      bottomLeft: "bottom",
      topLeft: "left"
    };

    return sideByReceiverId[receiver.id] || "top";
  }


  getReceiverTrackSegments(receiver, currentPhase, modifierVisualState = null) {
    if (modifierVisualState?.pendulum) {
      const trackState =
        this.getReceiverPendulumTrackState(
          receiver,
          modifierVisualState.pendulum
        );

      if (!trackState.trackVisible) {
        return [];
      }

      return [
        {
          start: trackState.start,
          end: trackState.end,
          side: trackState.side
        }
      ];
    }

    const trackState =
      this.getReceiverVisibleTrackState(
        receiver,
        modifierVisualState
      );

    if (!trackState.trackVisible) return [];

    return this.getRoundedTrackSegments(
      trackState.startDistance,
      trackState.length
    );
  }

  getReceiverTrackHitAreas(receiver, currentPhase, modifierVisualState = null) {
    const layout = this.getScaledLayout();
    return this.getReceiverTrackSegments(receiver, currentPhase, modifierVisualState).map((segment) => {
      return this.getSegmentHitArea(segment.start, segment.end, layout.railSize);
    });
  }

  getMovingReceiverTrackLength(modifierVisualState = null) {
    const receiverModifierState = this.getReceiverModifierState(modifierVisualState);
    return this.getReceiverTrackLength(receiverModifierState.isShort, modifierVisualState);
  }

  getMovingReceiverBaseDistance(receiver) {
    return this.getReceiverBaseDistance(receiver);
  }

  getMovingReceiverStartDistance(receiver, currentPhase, modifierVisualState = null) {
    return this.getReceiverTrackStartDistance(receiver, modifierVisualState);
  }

  getMovingReceiverTrackSegments(receiver, currentPhase, modifierVisualState = null) {
    return this.getReceiverTrackSegments(receiver, currentPhase, modifierVisualState);
  }

  getMovingReceiverTrackHitAreas(receiver, currentPhase, modifierVisualState = null) {
    return this.getReceiverTrackHitAreas(receiver, currentPhase, modifierVisualState);
  }

  getMovingReceiverIconPoint(
    receiver,
    currentPhase,
    modifierVisualState = null
  ) {
    if (modifierVisualState?.pendulum) {
      const trackState =
        this.getReceiverPendulumTrackState(
          receiver,
          modifierVisualState.pendulum
        );

      return trackState.iconVisible
        ? trackState.iconPoint
        : null;
    }

    const trackState =
      this.getReceiverVisibleTrackState(
        receiver,
        modifierVisualState
      );

    if (!trackState.iconVisible) return null;

    const iconPoint =
      this.getPointOnRoundedTrack(
        trackState.iconDistance
      );

    const iconInset =
      this.scaler.x(
        GAME_CONFIG.movingReceiverIconInset
      );

    return {
      x:
        iconPoint.x +
        iconPoint.inwardNormalX *
        iconInset,

      y:
        iconPoint.y +
        iconPoint.inwardNormalY *
        iconInset
    };
  }

  getMovingBottomGapSpawnOptions(currentPhase, modifierVisualState = null) {
    const bounds = this.getOuterTrackBounds();
    const occupiedIntervals = this.getMovingReceiverOccupiedBottomIntervals(
      currentPhase,
      modifierVisualState
    );
    const freeIntervals = this.getFreeBottomIntervals(bounds, occupiedIntervals);
    const safeSpawnOptions = this.getSafeBottomSpawnOptions(freeIntervals);

    if (safeSpawnOptions.length > 0) return safeSpawnOptions;

    const fallbackInterval = this.getLargestHorizontalInterval(freeIntervals);
    if (fallbackInterval) {
      console.warn("No safe moving bottom spawn gap found; using largest bottom gap fallback.");
      return [{
        spawnX: (fallbackInterval.leftX + fallbackInterval.rightX) / 2
      }];
    }

    console.warn("No moving bottom spawn gap found; using arena center fallback.");
    return [{
      spawnX: (bounds.left + bounds.right) / 2
    }];
  }

  getMovingReceiverOccupiedBottomIntervals(currentPhase, modifierVisualState = null) {
    const bounds = this.getOuterTrackBounds();
    const layout = this.getScaledLayout();
    const railCapMargin = layout.railSize / 2;
    const bottomCollisionBandTop = bounds.bottom - railCapMargin;

    const occupiedIntervals = this.receivers
      .flatMap((receiver) => this.getMovingReceiverTrackSegments(
        receiver,
        currentPhase,
        modifierVisualState
      ))
      .filter((segment) => {
        return (
          segment.start.y >= bottomCollisionBandTop ||
          segment.end.y >= bottomCollisionBandTop
        );
      })
      .map((segment) => {
        const leftX = Math.min(segment.start.x, segment.end.x);
        const rightX = Math.max(segment.start.x, segment.end.x);

        return {
          leftX: clamp(leftX - railCapMargin, bounds.left, bounds.right),
          rightX: clamp(rightX + railCapMargin, bounds.left, bounds.right)
        };
      })
      .filter((interval) => interval.rightX > interval.leftX)
      .sort((firstInterval, secondInterval) => firstInterval.leftX - secondInterval.leftX);

    return this.mergeHorizontalIntervals(occupiedIntervals);
  }

  getFreeBottomIntervals(bounds, occupiedIntervals) {
    const freeIntervals = [];
    let nextFreeLeftX = bounds.left;

    occupiedIntervals.forEach((occupiedInterval) => {
      if (occupiedInterval.leftX > nextFreeLeftX) {
        freeIntervals.push({
          leftX: nextFreeLeftX,
          rightX: occupiedInterval.leftX
        });
      }

      nextFreeLeftX = Math.max(nextFreeLeftX, occupiedInterval.rightX);
    });

    if (nextFreeLeftX < bounds.right) {
      freeIntervals.push({
        leftX: nextFreeLeftX,
        rightX: bounds.right
      });
    }

    return freeIntervals;
  }

  mergeHorizontalIntervals(intervals) {
    const mergeEpsilon = this.scaler.x(0.5);

    return intervals.reduce((mergedIntervals, interval) => {
      const previousInterval = mergedIntervals[mergedIntervals.length - 1];

      if (!previousInterval || interval.leftX > previousInterval.rightX + mergeEpsilon) {
        mergedIntervals.push({ ...interval });
        return mergedIntervals;
      }

      previousInterval.rightX = Math.max(previousInterval.rightX, interval.rightX);
      return mergedIntervals;
    }, []);
  }

  getSafeBottomSpawnOptions(freeIntervals) {
    const shapeRadius = this.scaler.x(GAME_CONFIG.shapeRadius);
    const safetyMargin = this.scaler.x(GAME_CONFIG.movingBottomSpawnSafetyMargin);
    const minimumBottomSpawnWidth = shapeRadius * 2 + safetyMargin * 2;

    return freeIntervals
      .filter((freeInterval) => freeInterval.rightX - freeInterval.leftX >= minimumBottomSpawnWidth)
      .map((freeInterval) => {
        const safeLeftX = freeInterval.leftX + shapeRadius + safetyMargin;
        const safeRightX = freeInterval.rightX - shapeRadius - safetyMargin;
        return {
          spawnX: (safeLeftX + safeRightX) / 2,
          safeLeftX,
          safeRightX
        };
      });
  }

  getLargestHorizontalInterval(intervals) {
    return intervals.reduce((largestInterval, interval) => {
      if (!largestInterval) return interval;

      const largestWidth = largestInterval.rightX - largestInterval.leftX;
      const intervalWidth = interval.rightX - interval.leftX;

      return intervalWidth > largestWidth ? interval : largestInterval;
    }, null);
  }

  getSegmentHitArea(startPoint, endPoint, thickness) {
    const halfThickness = thickness / 2;

    return {
      x: Math.min(startPoint.x, endPoint.x) - halfThickness,
      y: Math.min(startPoint.y, endPoint.y) - halfThickness,
      width: Math.abs(endPoint.x - startPoint.x) + thickness,
      height: Math.abs(endPoint.y - startPoint.y) + thickness
    };
  }

  circleOverlapsRect(circleX, circleY, radius, rectangle) {
    return (
      circleX + radius >= rectangle.x &&
      circleX - radius <= rectangle.x + rectangle.width &&
      circleY + radius >= rectangle.y &&
      circleY - radius <= rectangle.y + rectangle.height
    );
  }

  draw(
    context,
    currentPhase,
    wallColorAnimation = null,
    hitFeedbackByReceiverId = {},
    introVisualState = null,
    modifierVisualState = null
  ) {
    const railOpacity = introVisualState?.railOpacity ?? 1;
    const iconOpacity = introVisualState?.iconOpacity ?? 1;
    const receiverModifierState = this.getReceiverModifierState(modifierVisualState);

    if (receiverModifierState.isSliding) {
      if (wallColorAnimation && wallColorAnimation.progress < 1) {
        this.drawMovingReceiverTracksWithWallColorAnimation(
          context,
          currentPhase,
          wallColorAnimation,
          hitFeedbackByReceiverId,
          railOpacity,
          modifierVisualState
        );

        this.drawReceiverIconsWithWallColorAnimation(
          context,
          currentPhase,
          wallColorAnimation,
          hitFeedbackByReceiverId,
          iconOpacity,
          modifierVisualState
        );

        return;
      }

      this.receivers.forEach((receiver) =>
        this.drawMovingReceiverTrack(
          context,
          receiver,
          currentPhase,
          hitFeedbackByReceiverId[receiver.id] || 0,
          modifierVisualState,
          null,
          railOpacity
        )
      );

      this.drawReceiverIcons(
        context,
        currentPhase,
        iconOpacity,
        hitFeedbackByReceiverId,
        modifierVisualState
      );

      return;
    }

    if (wallColorAnimation && wallColorAnimation.progress < 1) {
      this.drawReceiverTracksWithWallColorAnimation(
        context,
        currentPhase,
        wallColorAnimation,
        hitFeedbackByReceiverId,
        railOpacity,
        modifierVisualState
      );

      this.drawReceiverIconsWithWallColorAnimation(
        context,
        currentPhase,
        wallColorAnimation,
        hitFeedbackByReceiverId,
        iconOpacity,
        modifierVisualState
      );

      return;
    }

    this.receivers.forEach((receiver) =>
      this.drawReceiverTrack(
        context,
        receiver,
        currentPhase,
        null,
        railOpacity,
        hitFeedbackByReceiverId[receiver.id] || 0,
        modifierVisualState
      )
    );

    this.drawReceiverIcons(
      context,
      currentPhase,
      iconOpacity,
      hitFeedbackByReceiverId,
      modifierVisualState
    );

  }

  drawMovingReceiverTracksWithWallColorAnimation(
    context,
    currentPhase,
    wallColorAnimation,
    hitFeedbackByReceiverId = {},
    opacity = 1,
    modifierVisualState = null
  ) {
    this.receivers.forEach((receiver) => {
      const previousColor = wallColorAnimation.previousColorsByPositionId
        ? NEON_COLORS[
        wallColorAnimation.previousColorsByPositionId[receiver.id]
        ]
        : this.getReceiverNeonColor(receiver, currentPhase);

      const currentColor =
        this.getReceiverNeonColor(receiver, currentPhase);

      const hitStrength =
        hitFeedbackByReceiverId[receiver.id] || 0;

      this.drawMovingReceiverTrack(
        context,
        receiver,
        currentPhase,
        hitStrength,
        modifierVisualState,
        previousColor,
        (1 - wallColorAnimation.progress) * opacity
      );

      this.drawMovingReceiverTrack(
        context,
        receiver,
        currentPhase,
        hitStrength,
        modifierVisualState,
        currentColor,
        wallColorAnimation.progress * opacity
      );
    });
  }

  drawReceiverTracksWithWallColorAnimation(
    context,
    currentPhase,
    wallColorAnimation,
    hitFeedbackByReceiverId = {},
    opacity = 1,
    modifierVisualState = null
  ) {
    this.receivers.forEach((receiver) => {
      const previousColor = wallColorAnimation.previousColorsByPositionId
        ? NEON_COLORS[
        wallColorAnimation.previousColorsByPositionId[receiver.id]
        ]
        : this.getReceiverNeonColor(receiver, currentPhase);

      const currentColor =
        this.getReceiverNeonColor(receiver, currentPhase);

      const hitStrength =
        hitFeedbackByReceiverId[receiver.id] || 0;

      this.drawReceiverTrack(
        context,
        receiver,
        currentPhase,
        previousColor,
        (1 - wallColorAnimation.progress) * opacity,
        hitStrength,
        modifierVisualState
      );

      this.drawReceiverTrack(
        context,
        receiver,
        currentPhase,
        currentColor,
        wallColorAnimation.progress * opacity,
        hitStrength,
        modifierVisualState
      );
    });
  }

  drawReceiverIconsWithWallColorAnimation(
    context,
    currentPhase,
    wallColorAnimation,
    hitFeedbackByReceiverId = {},
    opacity = 1,
    modifierVisualState = null
  ) {
    const previousIconPhase = {
      ...currentPhase,
      receiverColorsByPositionId:
        wallColorAnimation.previousColorsByPositionId ||
        currentPhase.receiverColorsByPositionId,

      receiverShapesByPositionId:
        wallColorAnimation.previousShapesByPositionId ||
        currentPhase.receiverShapesByPositionId
    };

    this.drawReceiverIcons(
      context,
      previousIconPhase,
      (1 - wallColorAnimation.progress) * opacity,
      hitFeedbackByReceiverId,
      modifierVisualState
    );

    this.drawReceiverIcons(
      context,
      currentPhase,
      wallColorAnimation.progress * opacity,
      hitFeedbackByReceiverId,
      modifierVisualState
    );
  }

  drawMovingReceiverTrack(
    context,
    receiver,
    currentPhase,
    hitStrength = 0,
    modifierVisualState = null,
    colorOverride = null,
    opacity = 1
  ) {
    const receiverVisual = this.getReceiverVisualStyle(
      receiver,
      currentPhase,
      opacity,
      modifierVisualState,
      colorOverride
    );
    const receiverNeonColor = receiverVisual.color;

    const thicknessMultiplier =
      1 +
      hitStrength *
      (GAME_CONFIG.receiverHitThicknessMultiplier - 1);

    const haloMultiplier =
      1 +
      hitStrength *
      (GAME_CONFIG.receiverHitHaloMultiplier - 1);

    context.save();
    context.shadowColor = receiverNeonColor;
    context.shadowBlur = this.scaler.x(48) * haloMultiplier * receiverVisual.glowMultiplier;
    context.strokeStyle = receiverNeonColor;
    context.lineCap = "round";
    context.lineJoin = "round";

    context.beginPath();
    this.getMovingReceiverTrackSegments(receiver, currentPhase, modifierVisualState).forEach((segment) => {
      context.moveTo(segment.start.x, segment.start.y);
      context.lineTo(segment.end.x, segment.end.y);
    });

    context.globalAlpha = receiverVisual.opacity;
    context.lineWidth = this.scaler.x(7) * thicknessMultiplier;
    context.stroke();
    context.restore();
  }

  drawReceiverTrack(context, receiver, currentPhase, colorOverride = null, opacity = 1, hitStrength = 0, modifierVisualState = null) {
    const receiverVisual = this.getReceiverVisualStyle(
      receiver,
      currentPhase,
      opacity,
      modifierVisualState,
      colorOverride
    );
    const receiverNeonColor = receiverVisual.color;

    const thicknessMultiplier =
      1 +
      hitStrength *
      (GAME_CONFIG.receiverHitThicknessMultiplier - 1);

    const haloMultiplier =
      1 +
      hitStrength *
      (GAME_CONFIG.receiverHitHaloMultiplier - 1);

    context.save();
    context.shadowColor = receiverNeonColor;
    context.shadowBlur = this.scaler.x(48) * haloMultiplier * receiverVisual.glowMultiplier;
    context.strokeStyle = receiverNeonColor;
    context.lineCap = "round";
    context.lineJoin = "round";
    context.lineWidth = this.scaler.x(4);

    context.beginPath();

    const trackSegments = this.getReceiverTrackSegments(
      receiver,
      currentPhase,
      modifierVisualState
    );

    trackSegments.forEach((segment, index) => {
      if (index === 0) {
        context.moveTo(segment.start.x, segment.start.y);
      }

      context.lineTo(segment.end.x, segment.end.y);
    });


    context.globalAlpha = receiverVisual.opacity;
    context.lineWidth = this.scaler.x(7) * thicknessMultiplier;
    context.globalCompositeOperation = "lighter";
    context.stroke();
    context.restore();
  }

  drawReceiverIcons(context, currentPhase, opacity = 1, hitFeedbackByReceiverId = {}, modifierVisualState = null) {
    const receiverIconRadius =
      this.scaler.x(GAME_CONFIG.shapeRadius);

    const iconPositionsByReceiverId = this.receivers.reduce(
      (positionsByReceiverId, receiver) => {
        positionsByReceiverId[receiver.id] =
          this.getMovingReceiverIconPoint(
            receiver,
            currentPhase,
            modifierVisualState
          );

        return positionsByReceiverId;
      },
      {}
    );

    this.receivers.forEach((receiver) => {
      const hitStrength =
        hitFeedbackByReceiverId[receiver.id] || 0;

      const strokeMultiplier =
        1 +
        hitStrength *
        (GAME_CONFIG.receiverIconHitThicknessMultiplier - 1);

      const glowMultiplier =
        1 +
        hitStrength *
        (GAME_CONFIG.receiverIconHitHaloMultiplier - 1);

      const iconVisual = this.getReceiverIconVisualStyle(
        receiver,
        currentPhase,
        opacity,
        modifierVisualState
      );

      const iconPosition = iconPositionsByReceiverId[receiver.id];

      if (!iconPosition) return;

      ShapeRenderer.draw(
        context,
        iconPosition,
        this.getReceiverShapeName(receiver, currentPhase),
        iconVisual.color,
        receiverIconRadius,
        iconVisual.opacity,
        glowMultiplier * iconVisual.glowMultiplier,
        strokeMultiplier
      );
    });
  }

  getReceiverModifierState(modifierVisualState) {
    return {
      isSliding: Boolean(modifierVisualState?.receivers?.isSliding),
      isShort: Boolean(modifierVisualState?.receivers?.isShort),
      movingOffset: modifierVisualState?.receivers?.movingOffset || 0
    };
  }

  getReceiverVisualStyle(receiver, currentPhase, opacity, modifierVisualState, colorOverride = null) {
    if (modifierVisualState?.blink?.isNeutral) {
      return {
        color: modifierVisualState.blink.railColor,
        opacity: opacity * modifierVisualState.blink.railOpacityMultiplier,
        glowMultiplier: modifierVisualState.blink.glowMultiplier
      };
    }

    return {
      color: colorOverride || this.getReceiverNeonColor(receiver, currentPhase),
      opacity,
      glowMultiplier: 1
    };
  }

  getReceiverIconVisualStyle(receiver, currentPhase, opacity, modifierVisualState) {
    if (modifierVisualState?.blink?.isNeutral) {
      return {
        color: modifierVisualState.blink.iconColor,
        opacity: 0,
        glowMultiplier: 0
      };
    }

    return {
      color: this.getReceiverNeonColor(receiver, currentPhase),
      opacity,
      glowMultiplier: 1
    };
  }

}

class ShapeRenderer {
  static draw(context, center, shapeName, color, radius, opacity = 1, glowMultiplier = 1, strokeMultiplier = 1) {
    context.save();
    context.strokeStyle = color;
    context.lineWidth = Math.max(radius * 0.06, 1.8);
    context.shadowColor = color;
    context.shadowBlur = radius * 0.75 * glowMultiplier;
    context.lineJoin = "round";
    context.lineCap = "round";

    ShapeRenderer.createPath(context, center, shapeName, radius);

    context.globalAlpha = opacity;
    context.lineWidth = Math.max(radius * 0.09, 2.6) * strokeMultiplier;
    context.globalCompositeOperation = "lighter";
    context.stroke();
    context.restore();
  }

  static createPath(context, center, shapeName, radius) {
    context.beginPath();

    if (shapeName === "circle") {
      context.arc(center.x, center.y, radius, 0, Math.PI * 2);
      return;
    }

    if (shapeName === "square") {
      const sideLength = radius * 1.45;
      context.rect(center.x - sideLength / 2, center.y - sideLength / 2, sideLength, sideLength);
      return;
    }

    if (shapeName === "triangle") {
      const triangleRadius = radius * 1.35;
      context.moveTo(center.x, center.y - triangleRadius);
      context.lineTo(center.x + triangleRadius * 0.9, center.y + triangleRadius * 0.72);
      context.lineTo(center.x - triangleRadius * 0.9, center.y + triangleRadius * 0.72);
      context.closePath();
      return;
    }

    if (shapeName === "hexagon") {
      context.moveTo(center.x, center.y - radius * 1.18);
      context.lineTo(center.x + radius * 0.98, center.y - radius * 0.55);
      context.lineTo(center.x + radius * 0.98, center.y + radius * 0.55);
      context.lineTo(center.x, center.y + radius * 1.18);
      context.lineTo(center.x - radius * 0.98, center.y + radius * 0.55);
      context.lineTo(center.x - radius * 0.98, center.y - radius * 0.55);
      context.closePath();
      return;
    }

    if (shapeName === "diamond") {
      context.moveTo(center.x, center.y - radius * 1.45);
      context.lineTo(center.x + radius * 0.78, center.y);
      context.lineTo(center.x, center.y + radius * 1.45);
      context.lineTo(center.x - radius * 0.78, center.y);
      context.closePath();
      return;
    }

    if (shapeName === "rectangle") {
      context.rect(
        center.x - radius * 1.45,
        center.y - radius * 0.46,
        radius * 2.9,
        radius * 0.92
      );
      return;
    }

    ShapeRenderer.createStarPath(context, center.x, center.y, radius * 0.56, radius * 1.08, 5);
  }

  static createRegularPolygonPath(context, x, y, radius, sideCount, rotation = -Math.PI / 2) {
    for (let index = 0; index < sideCount; index += 1) {
      const angle = rotation + (Math.PI * 2 * index) / sideCount;
      const pointX = x + Math.cos(angle) * radius;
      const pointY = y + Math.sin(angle) * radius;

      if (index === 0) {
        context.moveTo(pointX, pointY);
      } else {
        context.lineTo(pointX, pointY);
      }
    }

    context.closePath();
  }

  static createStarPath(context, x, y, innerRadius, outerRadius, spikeCount) {
    let angle = -Math.PI / 2;
    const angleStep = Math.PI / spikeCount;

    for (let index = 0; index < spikeCount * 2; index += 1) {
      const radius = index % 2 === 0 ? outerRadius : innerRadius;
      const pointX = x + Math.cos(angle) * radius;
      const pointY = y + Math.sin(angle) * radius;

      if (index === 0) {
        context.moveTo(pointX, pointY);
      } else {
        context.lineTo(pointX, pointY);
      }

      angle += angleStep;
    }

    context.closePath();
  }

  static roundRect(context, x, y, width, height, radius) {
    context.beginPath();
    context.moveTo(x + radius, y);
    context.lineTo(x + width - radius, y);
    context.quadraticCurveTo(x + width, y, x + width, y + radius);
    context.lineTo(x + width, y + height - radius);
    context.quadraticCurveTo(x + width, y + height, x + width - radius, y + height);
    context.lineTo(x + radius, y + height);
    context.quadraticCurveTo(x, y + height, x, y + height - radius);
    context.lineTo(x, y + radius);
    context.quadraticCurveTo(x, y, x + radius, y);
    context.closePath();
  }
}

class GameRules {
  constructor(arena) {
    this.arena = arena;
  }

  getCurrentPhase(score) {
    return Progression.getPhase(score);
  }

  getCurrentRuleName(score) {
    return this.getCurrentPhase(score).ruleName;
  }

  getLevel(score) {
    return this.getCurrentPhase(score).level;
  }

  getExpectedReceiver(fallingShape, currentPhase) {
    if (currentPhase.ruleName === "COLOR") {
      return this.arena.findReceiverByCurrentColor(fallingShape.colorId, currentPhase);
    }

    return this.arena.findReceiverByCurrentShape(fallingShape.shapeName, currentPhase);
  }
}

class DynamicRuleSequenceController {
  constructor() {
    this.reset();
  }

  reset() {
    this.activeRuleName = null;
    this.remainingAnswersInSequence = 0;
    this.activeRuleSequenceMode = "none";
  }

  getRuleNameForPhase(phase, requestedRuleSequenceMode) {
    if (this.hasActiveSequence()) {
      return this.activeRuleName;
    }

    if (!this.isSequenceModeEnabled(requestedRuleSequenceMode)) {
      return phase.ruleName;
    }

    this.startSequence(phase.ruleName, requestedRuleSequenceMode);
    return this.activeRuleName;
  }

  getPhaseWithCurrentRule(phase, requestedRuleSequenceMode) {
    if (this.hasActiveSequence()) {
      return {
        ...phase,
        ruleName: this.activeRuleName
      };
    }

    if (!this.isSequenceModeEnabled(requestedRuleSequenceMode)) {
      return phase;
    }

    this.startSequence(phase.ruleName, requestedRuleSequenceMode);

    return {
      ...phase,
      ruleName: this.activeRuleName
    };
  }

  consumeSuccessfulAnswer(
    answeredPhase,
    nextPhase = answeredPhase,
    requestedNextRuleSequenceMode = "none"
  ) {
    if (!this.hasActiveSequence()) return null;

    this.remainingAnswersInSequence -= 1;

    if (this.remainingAnswersInSequence > 0) return null;

    if (!this.isSequenceModeEnabled(requestedNextRuleSequenceMode)) {
      this.clearSequence();
      return nextPhase.ruleName;
    }

    this.activeRuleName = this.getOppositeRuleName(this.activeRuleName);
    this.activeRuleSequenceMode = requestedNextRuleSequenceMode;
    this.remainingAnswersInSequence = this.createSequenceLength(requestedNextRuleSequenceMode);
    return this.activeRuleName;
  }

  startSequence(initialRuleName, ruleSequenceMode) {
    this.activeRuleName = initialRuleName;
    this.activeRuleSequenceMode = ruleSequenceMode;
    this.remainingAnswersInSequence = this.createSequenceLength(ruleSequenceMode);
  }

  createSequenceLength(ruleSequenceMode) {
    const sequenceConfig = RULE_SEQUENCE_MODES[ruleSequenceMode];
    if (!sequenceConfig) return 0;

    return (
      sequenceConfig.minAnswers +
      Math.floor(
        Rng.next("rules") *
        (sequenceConfig.maxAnswers - sequenceConfig.minAnswers + 1)
      )
    );
  }

  forceNewSequence(phase, ruleSequenceMode) {
    if (!this.isSequenceModeEnabled(ruleSequenceMode)) {
      this.clearSequence();
      return;
    }

    this.startSequence(phase.ruleName, ruleSequenceMode);
  }

  hasActiveSequence() {
    return Boolean(
      this.activeRuleName &&
      this.remainingAnswersInSequence > 0 &&
      this.activeRuleSequenceMode !== "none"
    );
  }

  willSwitchRuleAfterNextSuccessfulAnswer() {
    return this.hasActiveSequence() && this.remainingAnswersInSequence <= 1;
  }

  clearSequence() {
    this.activeRuleName = null;
    this.remainingAnswersInSequence = 0;
    this.activeRuleSequenceMode = "none";
  }

  isSequenceModeEnabled(ruleSequenceMode) {
    return Boolean(RULE_SEQUENCE_MODES[ruleSequenceMode]);
  }

  getOppositeRuleName(ruleName) {
    return ruleName === "COLOR" ? "SHAPE" : "COLOR";
  }
}

class ReceiverPermutationController {
  constructor({ initialReceiverColorsByPositionId, initialReceiverShapesByPositionId }) {
    this.initialReceiverColorsByPositionId = initialReceiverColorsByPositionId;
    this.initialReceiverShapesByPositionId = initialReceiverShapesByPositionId;
    this.receiverIds = Object.keys(initialReceiverColorsByPositionId);
    this.reset();
  }

  reset() {
    this.currentReceiverColorsByPositionId = { ...this.initialReceiverColorsByPositionId };
    this.currentReceiverShapesByPositionId = { ...this.initialReceiverShapesByPositionId };
    this.previousReceiverColorsByPositionId = null;
    this.previousReceiverShapesByPositionId = null;
    this.permutationStartedAt = 0;
    this.permutationProgress = 1;
    this.isAnimating = false;
  }

  syncToPhase(phase) {
    this.currentReceiverColorsByPositionId = { ...phase.receiverColorsByPositionId };
    this.currentReceiverShapesByPositionId = { ...phase.receiverShapesByPositionId };
    this.previousReceiverColorsByPositionId = null;
    this.previousReceiverShapesByPositionId = null;
    this.permutationStartedAt = 0;
    this.permutationProgress = 1;
    this.isAnimating = false;
  }

  startPermutation(currentTime, phase, permutationMode) {
    const shouldPermuteColors = usesColorPermutation(permutationMode);
    const shouldPermuteShapes = usesShapePermutation(permutationMode);

    this.previousReceiverColorsByPositionId = shouldPermuteColors ? { ...this.currentReceiverColorsByPositionId } : null;
    this.previousReceiverShapesByPositionId = shouldPermuteShapes ? { ...this.currentReceiverShapesByPositionId } : null;

    if (shouldPermuteColors) {
      this.currentReceiverColorsByPositionId = this.createForcedPermutation(this.previousReceiverColorsByPositionId);
    }

    if (shouldPermuteShapes) {
      this.currentReceiverShapesByPositionId = this.createForcedPermutation(this.previousReceiverShapesByPositionId);
    }

    this.permutationStartedAt = currentTime;
    this.permutationProgress = 0;
    this.isAnimating = shouldPermuteColors || shouldPermuteShapes;
  }

  update(currentTime) {
    if (!this.isAnimating) return false;

    const elapsedPermutationMs = currentTime - this.permutationStartedAt;
    this.permutationProgress = clamp(elapsedPermutationMs / GAME_CONFIG.receiverPermutationDurationMs, 0, 1);

    if (this.permutationProgress < 1) return false;

    this.previousReceiverColorsByPositionId = null;
    this.previousReceiverShapesByPositionId = null;
    this.isAnimating = false;
    return true;
  }

  createForcedPermutation(previousValuesByPositionId) {
    const previousValues = this.receiverIds.map((receiverId) => previousValuesByPositionId[receiverId]);

    for (let attempt = 0; attempt < 40; attempt += 1) {
      const shuffledValues = this.shuffleValues(previousValues);
      const isForcedPermutation = shuffledValues.every((value, index) => {
        return value !== previousValuesByPositionId[this.receiverIds[index]];
      });

      if (isForcedPermutation) {
        return this.mapValuesToReceivers(shuffledValues);
      }
    }

    return this.rotateValuesClockwise(previousValuesByPositionId);
  }

  shuffleValues(values) {
    const shuffledValues = [...values];

    for (let index = shuffledValues.length - 1; index > 0; index -= 1) {
      const randomIndex = Math.floor(Rng.next("walls") * (index + 1));
      [shuffledValues[index], shuffledValues[randomIndex]] = [shuffledValues[randomIndex], shuffledValues[index]];
    }

    return shuffledValues;
  }

  mapValuesToReceivers(values) {
    return this.receiverIds.reduce((valuesByReceiverId, receiverId, index) => {
      valuesByReceiverId[receiverId] = values[index];
      return valuesByReceiverId;
    }, {});
  }

  rotateValuesClockwise(previousValuesByPositionId) {
    const nextValuesByPositionId = {};

    Object.entries(CLOCKWISE_RECEIVER_ROTATION_BY_POSITION_ID).forEach(([fromReceiverId, toReceiverId]) => {
      nextValuesByPositionId[toReceiverId] = previousValuesByPositionId[fromReceiverId];
    });

    return nextValuesByPositionId;
  }

  getPhaseWithCurrentPermutation(phase, permutationMode) {
    return {
      ...phase,
      receiverColorsByPositionId: this.currentReceiverColorsByPositionId,
      receiverShapesByPositionId: this.currentReceiverShapesByPositionId
    };
  }


  get isActive() {
    return this.isAnimating && this.permutationProgress < 1;
  }

  get animationState() {
    if (!this.isAnimating || this.permutationProgress >= 1) return null;

    return {
      previousColorsByPositionId: this.previousReceiverColorsByPositionId,
      previousShapesByPositionId: this.previousReceiverShapesByPositionId,
      progress: this.permutationProgress
    };
  }
}

class ReceiverRotationController {
  constructor({ initialValuesByPositionId, intervalMs, durationMs }) {
    this.initialValuesByPositionId = initialValuesByPositionId;
    this.intervalMs = intervalMs;
    this.durationMs = durationMs;
    this.reset();
  }

  reset() {
    this.currentValuesByPositionId = { ...this.initialValuesByPositionId };
    this.previousValuesByPositionId = null;
    this.isActive = false;
    this.lastRotationTime = 0;
    this.rotationStartedAt = 0;
    this.rotationProgress = 1;
  }

  syncValues(valuesByPositionId) {
    this.currentValuesByPositionId = { ...valuesByPositionId };
    this.previousValuesByPositionId = null;
    this.isActive = false;
    this.lastRotationTime = 0;
    this.rotationStartedAt = 0;
    this.rotationProgress = 1;
  }

  stop() {
    this.isActive = false;
    this.previousValuesByPositionId = null;
    this.lastRotationTime = 0;
    this.rotationStartedAt = 0;
    this.rotationProgress = 1;
  }

  update(currentTime, shouldRunRotation) {
    if (!shouldRunRotation) {
      if (this.isActive) {
        this.stop();
      }
      return;
    }

    if (!this.isActive) {
      this.start(currentTime);
      return;
    }

    this.updateAnimationProgress(currentTime);

    if (currentTime - this.lastRotationTime >= this.intervalMs) {
      this.rotateClockwise(currentTime);
    }
  }

  start(currentTime) {
    this.isActive = true;
    this.previousValuesByPositionId = null;
    this.lastRotationTime = currentTime;
    this.rotationStartedAt = 0;
    this.rotationProgress = 1;
  }

  updateAnimationProgress(currentTime) {
    if (this.rotationProgress >= 1) return;

    const elapsedRotationMs = currentTime - this.rotationStartedAt;
    this.rotationProgress = clamp(elapsedRotationMs / this.durationMs, 0, 1);

    if (this.rotationProgress === 1) {
      this.previousValuesByPositionId = null;
    }
  }

  rotateClockwise(currentTime) {
    const previousValuesByPositionId = { ...this.currentValuesByPositionId };
    const nextValuesByPositionId = {};

    Object.entries(CLOCKWISE_RECEIVER_ROTATION_BY_POSITION_ID).forEach(([fromReceiverId, toReceiverId]) => {
      nextValuesByPositionId[toReceiverId] = previousValuesByPositionId[fromReceiverId];
    });

    this.previousValuesByPositionId = previousValuesByPositionId;
    this.currentValuesByPositionId = nextValuesByPositionId;
    this.rotationStartedAt = currentTime;
    this.lastRotationTime = currentTime;
    this.rotationProgress = 0;
  }

  get animationProgress() {
    return this.rotationProgress;
  }

  get previousValues() {
    if (!this.previousValuesByPositionId || this.rotationProgress >= 1) return null;
    return this.previousValuesByPositionId;
  }
}


class ChallengePhysics {
  static getSpawnImpulse(
    challengePhase,
    fallDifficulty = "normal"
  ) {
    const gravityConfig =
      getGravityDifficultyConfig(fallDifficulty);

    const impulseMultiplier =
      Math.sqrt(
        gravityConfig.upwardGravityMultiplier
      );

    return (
      GAME_CONFIG.spawnImpulse *
      impulseMultiplier
    );
  }

  static getGravityValues(
    challengePhase,
    spawnEntryMode = "bottom",
    fallDifficulty = "normal"
  ) {
    const gravityConfig =
      getGravityDifficultyConfig(fallDifficulty);

    let baseGravity = GAME_CONFIG.gravity;

    if (spawnEntryMode === "top") {
      baseGravity *= GAME_CONFIG.topSpawnGravityMultiplier;
    }

    return {
      upwardGravity:
        baseGravity *
        gravityConfig.upwardGravityMultiplier,

      downwardGravity:
        baseGravity *
        gravityConfig.downwardGravityMultiplier
    };
  }
}

class GameStateController {
  constructor(initialState = "ready") {
    this.currentState = initialState;
  }

  set(stateName) {
    this.currentState = stateName;
  }

  is(stateName) {
    return this.currentState === stateName;
  }

  get value() {
    return this.currentState;
  }

  get canReceiveInput() {
    return this.is("playing");
  }

  get isWaitingToStart() {
    return this.is("waiting");
  }

  get isShowingModifierIntro() {
    return this.is("modifierIntro");
  }
}

class BlinkController {
  constructor({ visibleDurationMs, neutralDurationMs }) {
    this.visibleDurationMs = visibleDurationMs;
    this.neutralDurationMs = neutralDurationMs;
    this.reset();
  }

  reset() {
    this.startedAt = GameClock.now();
  }

  getVisualState(currentTime, isEnabled) {
    if (!isEnabled) return null;

    const cycleDurationMs = this.visibleDurationMs + this.neutralDurationMs;
    const elapsedCycleMs = (currentTime - this.startedAt) % cycleDurationMs;

    if (elapsedCycleMs < this.visibleDurationMs) {
      return { isNeutral: false };
    }

    return {
      isNeutral: true,
      ...NEUTRAL_RECEIVER_VISUALS
    };
  }
}

class PulseController {
  constructor({ cycleDurationMs, minLengthMultiplier }) {
    this.cycleDurationMs = cycleDurationMs;
    this.minLengthMultiplier = minLengthMultiplier;
    this.reset();
  }

  reset() {
    this.startedAt = GameClock.now();
  }

  getVisualState(currentTime, isEnabled) {
    if (!isEnabled) return null;

    const elapsedCycleMs = (currentTime - this.startedAt) % this.cycleDurationMs;
    const cycleProgress = elapsedCycleMs / this.cycleDurationMs;
    const shrinkAmount = (1 - Math.cos(cycleProgress * Math.PI * 2)) / 2;
    const lengthMultiplier = 1 - (1 - this.minLengthMultiplier) * shrinkAmount;

    return { lengthMultiplier };
  }
}

class WaveController {
  constructor({ cycleDurationMs, minLengthMultiplier }) {
    this.cycleDurationMs = cycleDurationMs;
    this.minLengthMultiplier = minLengthMultiplier;
    this.reset();
  }

  reset() {
    this.startedAt = GameClock.now();
  }

  getVisualState(currentTime, isEnabled) {
    if (!isEnabled) return null;

    const elapsedCycleMs = (currentTime - this.startedAt) % this.cycleDurationMs;
    const cycleProgress = elapsedCycleMs / this.cycleDurationMs;
    const phaseProgress = (cycleProgress * 4) % 1;
    const phaseIndex = Math.floor(cycleProgress * 4);
    const isShrinking = phaseIndex === 0 || phaseIndex === 2;
    const lengthMultiplier = isShrinking
      ? this.interpolateLength(1, this.minLengthMultiplier, phaseProgress)
      : this.interpolateLength(this.minLengthMultiplier, 1, phaseProgress);
    const isAnchoredToStart = phaseIndex === 0 || phaseIndex === 1;

    return {
      lengthMultiplier,
      anchorSide: isAnchoredToStart ? "start" : "end",
      iconEdge: isAnchoredToStart ? "end" : "start",
      iconVisible: lengthMultiplier > this.minLengthMultiplier + 0.001
    };
  }

  interpolateLength(start, end, progress) {
    const easedProgress = (1 - Math.cos(progress * Math.PI)) / 2;
    return start + (end - start) * easedProgress;
  }
}

class FlowController {
  constructor({ cycleDurationMs, minLengthMultiplier }) {
    this.cycleDurationMs = cycleDurationMs;
    this.minLengthMultiplier = minLengthMultiplier;
    this.reset();
  }

  reset() {
    this.startedAt = null;
    this.isAligning = false;
    this.direction = "clockwise";
  }

  startAlignment() {
    if (this.startedAt !== null || this.isAligning) return;

    this.isAligning = true;
  }

  startFlow(currentTime) {
    this.isAligning = false;
    this.startedAt = currentTime;
  }

  getVisualState(currentTime, isEnabled, direction = "clockwise") {
    if (!isEnabled) {
      this.reset();
      return null;
    }

    this.direction = direction;

    if (this.startedAt === null) {
      return null;
    }

    const elapsedMs =
      currentTime - this.startedAt;

    const cycleIndex =
      Math.floor(
        elapsedMs / this.cycleDurationMs
      );

    const elapsedCycleMs =
      elapsedMs % this.cycleDurationMs;

    return {
      progress:
        elapsedCycleMs /
        this.cycleDurationMs,

      cycleIndex,

      direction,

      minLengthMultiplier:
        this.minLengthMultiplier
    };
  }
}

class PendulumController {
  constructor({ cycleDurationMs }) {
    this.cycleDurationMs = cycleDurationMs;
    this.reset();
  }

  reset() {
    this.startedAt = GameClock.now();
  }

  getVisualState(currentTime, isEnabled) {
    if (!isEnabled) return null;

    const elapsedMs = currentTime - this.startedAt;
    const phase = (elapsedMs % this.cycleDurationMs) / this.cycleDurationMs;

    return {
      progress: (1 - Math.cos(phase * Math.PI * 2)) / 2
    };
  }
}

class ScatterController {
  constructor() {
    this.positionsByReceiverId = null;
  }

  reset() {
    this.positionsByReceiverId = null;
  }

  randomize(arena) {
    const perimeterLength = arena.getRoundedTrackPerimeterLength();
    const receiverLength = arena.scaler.x(GAME_CONFIG.scatterReceiverTrackLength);
    const minimumSpacing = receiverLength + arena.scaler.x(GAME_CONFIG.scatterMinGap);
    const centerDistances = this.createRandomCenterDistances(
      arena.receivers.length,
      perimeterLength,
      minimumSpacing
    );

    this.positionsByReceiverId = arena.receivers.reduce(
      (positionsByReceiverId, receiver, index) => {
        positionsByReceiverId[receiver.id] = arena.normalizeOuterTrackDistance(
          centerDistances[index] - receiverLength / 2
        );
        return positionsByReceiverId;
      },
      {}
    );
  }

  createRandomCenterDistances(count, perimeterLength, minimumSpacing) {
    const centerDistances = [];

    for (let index = 0; index < count; index += 1) {
      let acceptedDistance = null;

      for (let attempt = 0; attempt < GAME_CONFIG.scatterPlacementAttempts; attempt += 1) {
        const candidateDistance = Rng.next("walls") * perimeterLength;

        if (this.isCenterDistanceAllowed(
          candidateDistance,
          centerDistances,
          perimeterLength,
          minimumSpacing
        )) {
          acceptedDistance = candidateDistance;
          break;
        }
      }

      if (acceptedDistance === null) {
        return this.createFallbackCenterDistances(count, perimeterLength);
      }

      centerDistances.push(acceptedDistance);
    }

    return centerDistances;
  }

  createFallbackCenterDistances(count, perimeterLength) {
    const spacing = perimeterLength / count;
    const offset = Rng.next("walls") * spacing;

    return Array.from(
      { length: count },
      (_, index) => offset + spacing * index
    );
  }

  isCenterDistanceAllowed(candidateDistance, centerDistances, perimeterLength, minimumSpacing) {
    return centerDistances.every((centerDistance) => {
      return this.getCircularDistance(
        candidateDistance,
        centerDistance,
        perimeterLength
      ) >= minimumSpacing;
    });
  }

  getCircularDistance(firstDistance, secondDistance, perimeterLength) {
    const directDistance = Math.abs(firstDistance - secondDistance);
    return Math.min(directDistance, perimeterLength - directDistance);
  }

  getVisualState(isEnabled) {
    if (!isEnabled || !this.positionsByReceiverId) return null;

    return {
      positionsByReceiverId: this.positionsByReceiverId
    };
  }
}

class SpawnController {
  constructor(game) {
    this.game = game;
    this.strategies = {
      bottom: (phase) => this.shouldSpawnThroughMovingGaps()
        ? this.getMovingGapSpawn(phase)
        : this.getBottomSpawn(),
      bottomCorners: () => this.getBottomCornerSpawn(),
      top: () => this.getTopSpawn(),
      side: () => this.getSideSpawn()
    };
  }

  getSingleShapeSpawn(phase) {
    const spawnMode = this.game.getCurrentSpawnMode();
    const spawnStrategy =
      this.strategies[spawnMode] ||
      this.strategies.bottom;

    return spawnStrategy(phase);
  }

  // Coins courts qui glissent : la forme sort par un trou du bord du bas.
  shouldSpawnThroughMovingGaps() {
    const modifiers = this.game.activeModifiers;
    return Boolean(modifiers.slide && modifiers.shortReceivers);
  }

  getBottomSpawn() {
    const { scaler } = this.game;

    return {
      x: scaler.x(GAME_CONFIG.designWidth / 2),
      y: scaler.y(scaler.designHeight + 38),
      velocityX: 0,
      velocityY: scaler.y(this.game.currentChallengeSpawnImpulse),
      entryMode: "bottom"
    };
  }

  getBottomCornerSpawn() {
    const { scaler } = this.game;

    const spawnFromLeft =
      Rng.next("shapes") < 0.5;

    const spawnX = spawnFromLeft
      ? GAME_CONFIG.bottomCornerSpawnInset
      : GAME_CONFIG.designWidth -
      GAME_CONFIG.bottomCornerSpawnInset;

    const horizontalImpulse = spawnFromLeft
      ? GAME_CONFIG.bottomCornerSpawnHorizontalImpulse
      : -GAME_CONFIG.bottomCornerSpawnHorizontalImpulse;

    return {
      x: scaler.x(spawnX),

      y: scaler.y(
        scaler.designHeight + 38
      ),

      velocityX: scaler.x(
        horizontalImpulse
      ),

      velocityY: scaler.y(
        this.game.currentChallengeSpawnImpulse
      ),

      entryMode: "bottom",
      physicalSide: spawnFromLeft
        ? "left"
        : "right"
    };
  }

  getTopSpawn() {
    const { scaler } = this.game;

    return {
      x: scaler.x(GAME_CONFIG.designWidth / 2),
      y: scaler.y(40),
      velocityX: 0,
      velocityY: 0,
      entryMode: "top"
    };
  }

  getSideSpawn() {
    return Rng.next("shapes") < 0.5 ? this.getLeftSpawn() : this.getRightSpawn();
  }

  getLeftSpawn() {
    const { scaler } = this.game;
    const spawnY =
      scaler.y(
        scaler.designHeight *
        GAME_CONFIG.sideEntryHeightRatio
      );

    return {
      x: scaler.x(-GAME_CONFIG.shapeRadius - 8),
      y: spawnY,
      velocityX: scaler.x(GAME_CONFIG.sideEntryHorizontalImpulse),
      velocityY: scaler.y(GAME_CONFIG.sideEntryUpwardImpulse),
      entryMode: "side",
      physicalSide: "left"
    };
  }

  getRightSpawn() {
    const { scaler } = this.game;
    const spawnY =
      scaler.y(
        scaler.designHeight *
        GAME_CONFIG.sideEntryHeightRatio
      );

    return {
      x: scaler.x(GAME_CONFIG.designWidth + GAME_CONFIG.shapeRadius + 8),
      y: spawnY,
      velocityX: scaler.x(-GAME_CONFIG.sideEntryHorizontalImpulse),
      velocityY: scaler.y(GAME_CONFIG.sideEntryUpwardImpulse),
      entryMode: "side",
      physicalSide: "right"
    };
  }

  getMovingGapSpawn(phase) {
    const modifierVisualState = this.game.getModifierVisualState(GameClock.now());
    const spawnOptions = this.game.arena.getMovingBottomGapSpawnOptions(
      phase,
      modifierVisualState
    );
    const { spawnX } = getRandomItem(spawnOptions);

    return {
      x: spawnX,
      y: this.game.scaler.y(this.game.scaler.designHeight + 38),
      velocityX: this.getMovingBottomSpawnVelocityX(spawnX),
      velocityY: this.game.scaler.y(this.game.currentChallengeSpawnImpulse),
      entryMode: "bottom"
    };
  }

  getMovingBottomSpawnVelocityX(spawnX) {
    const { scaler } = this.game;
    const arenaCenterX = scaler.x(GAME_CONFIG.designWidth / 2);
    const centerZoneHalfWidth = scaler.x(GAME_CONFIG.movingBottomSpawnCenterZoneWidth / 2);

    if (spawnX < arenaCenterX - centerZoneHalfWidth) {
      return scaler.x(GAME_CONFIG.movingBottomSpawnHorizontalImpulse);
    }

    if (spawnX > arenaCenterX + centerZoneHalfWidth) {
      return -scaler.x(GAME_CONFIG.movingBottomSpawnHorizontalImpulse);
    }

    return 0;
  }
}

class ChallengeManager {
  constructor() {
    this.multiShapeTimeoutIds = [];
    this.nextSingleShapeTimeoutId = null;
    this.burstShapeTimeoutIds = [];
    this.clear();
  }

  clear() {
    this.clearMultiShapeTimeouts();
    this.clearBurstShapeTimeouts();
    this.activeShape = null;
    this.currentShapes = [];
    this.activeShapeIndex = null;
    this.currentChallengePhase = null;
    this.selectedShape = null;
    this.multiShapes = [];
    this.multiShapeCount = 0;
    this.burstShapes = [];
    this.burstActiveIndex = null;
    this.burstShapeCount = 0;
    this.twinShapes = [];
    this.twinActiveIndex = null;
    this.twinShapeCount = 0;
  }

  setSingleShape(fallingShape, challengePhase = null) {
    this.multiShapes = [];
    this.multiShapeCount = 0;
    this.burstShapes = [];
    this.burstActiveIndex = null;
    this.burstShapeCount = 0;
    this.twinShapes = [];
    this.twinActiveIndex = null;
    this.twinShapeCount = 0;
    this.currentShapes = this.currentShapes.filter((shape) => shape.state !== "resolved");
    this.activeShape = fallingShape;
    this.currentShapes.push(fallingShape);
    this.activeShapeIndex = this.currentShapes.indexOf(fallingShape);
    this.currentChallengePhase = challengePhase;
    this.selectedShape = null;
  }

  startBurstChallenge(firstShape, challengePhase, shapeCount) {
    this.multiShapes = [];
    this.multiShapeCount = 0;
    this.twinShapes = [];
    this.twinActiveIndex = null;
    this.twinShapeCount = 0;
    this.currentShapes = this.currentShapes.filter((shape) => shape.state !== "resolved");
    this.currentChallengePhase = challengePhase;
    this.burstShapes = [firstShape];
    this.burstActiveIndex = 0;
    this.burstShapeCount = shapeCount;
    this.currentShapes.push(firstShape);
    this.activeShape = firstShape;
    this.activeShapeIndex = this.currentShapes.indexOf(firstShape);
    this.selectedShape = null;
  }

  appendBurstShape(fallingShape, burstShapeIndex) {
    this.burstShapes[burstShapeIndex] = fallingShape;
    this.currentShapes.push(fallingShape);

    if (this.burstActiveIndex === burstShapeIndex && !this.activeShape) {
      this.activateBurstShapeAtIndex(burstShapeIndex);
    }
  }

  activateBurstShapeAtIndex(burstShapeIndex) {
    const nextShape = this.burstShapes[burstShapeIndex];

    if (!nextShape || nextShape.state === "resolved" || nextShape.hasBeenThrown) {
      this.activeShape = null;
      this.activeShapeIndex = null;
      return false;
    }

    nextShape.state = "active";
    this.activeShape = nextShape;
    this.activeShapeIndex = this.currentShapes.indexOf(nextShape);
    this.selectedShape = null;
    return true;
  }

  advanceBurstAfterActiveShape(fallingShape) {
    if (!this.isActiveBurstShape(fallingShape)) return false;

    this.activeShape = null;
    this.activeShapeIndex = null;
    this.selectedShape = null;
    this.burstActiveIndex += 1;

    while (
      this.burstActiveIndex < this.burstShapeCount &&
      this.burstShapes[this.burstActiveIndex]?.state === "resolved"
    ) {
      this.burstActiveIndex += 1;
    }

    if (this.burstActiveIndex >= this.burstShapeCount) {
      return true;
    }

    this.activateBurstShapeAtIndex(this.burstActiveIndex);
    return false;
  }

  isBurstChallengeActive() {
    return this.burstShapeCount > 0;
  }

  isBurstShape(fallingShape) {
    return Boolean(fallingShape?.isBurstShape) || this.burstShapes.includes(fallingShape);
  }

  isActiveBurstShape(fallingShape) {
    return this.isBurstChallengeActive() && this.burstShapes[this.burstActiveIndex] === fallingShape;
  }

  startTwinChallenge(firstShape, secondShape, challengePhase) {
    this.multiShapes = [];
    this.multiShapeCount = 0;
    this.burstShapes = [];
    this.burstActiveIndex = null;
    this.burstShapeCount = 0;
    this.currentShapes = this.currentShapes.filter((shape) => shape.state !== "resolved");
    this.currentChallengePhase = challengePhase;
    this.twinShapes = [firstShape, secondShape];
    this.twinActiveIndex = 0;
    this.twinShapeCount = 2;
    this.currentShapes.push(firstShape, secondShape);
    this.activeShape = firstShape;
    this.activeShapeIndex = this.currentShapes.indexOf(firstShape);
    this.selectedShape = null;
  }

  activateTwinShapeAtIndex(twinShapeIndex) {
    const nextShape = this.twinShapes[twinShapeIndex];

    if (!nextShape || nextShape.state === "resolved" || nextShape.hasBeenThrown) {
      this.activeShape = null;
      this.activeShapeIndex = null;
      return false;
    }

    nextShape.state = "active";
    this.activeShape = nextShape;
    this.activeShapeIndex = this.currentShapes.indexOf(nextShape);
    this.selectedShape = null;
    return true;
  }

  advanceTwinAfterActiveShape(fallingShape) {
    if (!this.isActiveTwinShape(fallingShape)) return false;

    this.activeShape = null;
    this.activeShapeIndex = null;
    this.selectedShape = null;
    this.twinActiveIndex += 1;

    while (
      this.twinActiveIndex < this.twinShapeCount &&
      this.twinShapes[this.twinActiveIndex]?.state === "resolved"
    ) {
      this.twinActiveIndex += 1;
    }

    if (this.twinActiveIndex >= this.twinShapeCount) {
      return true;
    }

    this.activateTwinShapeAtIndex(this.twinActiveIndex);
    return false;
  }

  isTwinChallengeActive() {
    return this.twinShapeCount > 0;
  }

  isTwinShape(fallingShape) {
    return Boolean(fallingShape?.isTwinShape) || this.twinShapes.includes(fallingShape);
  }

  isActiveTwinShape(fallingShape) {
    return this.isTwinChallengeActive() && this.twinShapes[this.twinActiveIndex] === fallingShape;
  }

  startMultiShapeChallenge(firstShape, challengePhase, shapeCount) {
    this.burstShapes = [];
    this.burstActiveIndex = null;
    this.burstShapeCount = 0;
    this.twinShapes = [];
    this.twinActiveIndex = null;
    this.twinShapeCount = 0;
    this.currentChallengePhase = challengePhase;
    this.currentShapes = [firstShape];
    this.multiShapes = [firstShape];
    this.multiShapeCount = shapeCount;
    this.activeShape = firstShape;
    this.activeShapeIndex = 0;
    this.selectedShape = null;
  }

  appendMultiShape(fallingShape, shapeIndex) {
    this.multiShapes[shapeIndex] = fallingShape;
    this.currentShapes.push(fallingShape);
  }

  isMultiShapeChallengeActive() {
    return this.multiShapeCount > 1;
  }

  isMultiShapeShape(fallingShape) {
    return Boolean(fallingShape?.isMultiShape) || this.multiShapes.includes(fallingShape);
  }

  areAllMultiShapesResolved() {
    const spawnedShapeCount = this.multiShapes.filter(Boolean).length;
    return (
      this.multiShapeCount > 1 &&
      spawnedShapeCount === this.multiShapeCount &&
      this.multiShapes.every((shape) => shape?.state === "resolved")
    );
  }

  moveActiveShapeToLaunchedShapes() {
    const launchedShape = this.activeShape;
    if (!launchedShape) return null;

    this.activeShape = null;
    this.activeShapeIndex = null;
    this.selectedShape = null;
    return launchedShape;
  }

  selectShapeForSwipe(fallingShape) {
    this.selectedShape = fallingShape;
    this.activeShape = fallingShape;
    this.activeShapeIndex = this.currentShapes.indexOf(fallingShape);
  }

  clearSelectedShape() {
    this.selectedShape = null;
  }

  clearActiveShapeSelection() {
    this.activeShapeIndex = null;
    this.activeShape = null;
    this.selectedShape = null;
  }

  findSelectableShapeAtPoint(point) {
    return this.currentShapes.find((fallingShape) => {
      if (!fallingShape.canReceiveSwipe || fallingShape.hasBeenThrown) return false;

      const distanceFromShapeCenter = Math.hypot(point.x - fallingShape.x, point.y - fallingShape.y);
      return distanceFromShapeCenter <= fallingShape.radius * GAME_CONFIG.shapeSwipeHitboxMultiplier;
    }) || null;
  }

  areAllShapesResolved() {
    return this.currentShapes.length > 0 && this.currentShapes.every((fallingShape) => fallingShape.state === "resolved");
  }

  setMultiShapeTimeout(timeoutId) {
    this.multiShapeTimeoutIds.push(timeoutId);
  }

  removeMultiShapeTimeout(timeoutIdToRemove) {
    this.multiShapeTimeoutIds = this.multiShapeTimeoutIds.filter(
      (timeoutId) => timeoutId !== timeoutIdToRemove
    );
  }

  clearMultiShapeTimeouts() {
    this.multiShapeTimeoutIds.forEach((timeoutId) => GameClock.clearTimeout(timeoutId));
    this.multiShapeTimeoutIds = [];
  }

  setNextSingleShapeTimeout(timeoutId) {
    this.nextSingleShapeTimeoutId = timeoutId;
  }

  clearNextSingleShapeTimeout() {
    if (this.nextSingleShapeTimeoutId === null) return;

    GameClock.clearTimeout(this.nextSingleShapeTimeoutId);
    this.nextSingleShapeTimeoutId = null;
  }

  setBurstShapeTimeout(timeoutId) {
    this.burstShapeTimeoutIds.push(timeoutId);
  }

  clearBurstShapeTimeouts() {
    this.burstShapeTimeoutIds.forEach((timeoutId) => GameClock.clearTimeout(timeoutId));
    this.burstShapeTimeoutIds = [];
  }

  removeBurstShapeTimeout(timeoutIdToRemove) {
    this.burstShapeTimeoutIds = this.burstShapeTimeoutIds.filter(
      (timeoutId) => timeoutId !== timeoutIdToRemove
    );
  }

  hasPendingNextSingleShape() {
    return this.nextSingleShapeTimeoutId !== null;
  }

  hasUnresolvedShapes() {
    return this.currentShapes.some((fallingShape) => fallingShape.state !== "resolved");
  }

  getVisibleShapes() {
    return this.currentShapes;
  }
}

class ThrowController {
  constructor({ scaler, arena, getActiveShape }) {
    this.scaler = scaler;
    this.arena = arena;
    this.getActiveShape = getActiveShape;
  }

  throwFromSwipe(swipeGesture) {
    const activeShape = this.getActiveShape();
    if (!activeShape || !activeShape.canReceiveSwipe || swipeGesture.distance < this.scaler.x(GAME_CONFIG.minSwipeDistance)) return;

    const direction = {
      x: swipeGesture.deltaX,
      y: swipeGesture.deltaY
    };
    const throwForce = this.calculateSwipeThrowForce(swipeGesture.distance, swipeGesture.durationMs);

    activeShape.throwToward(
      direction,
      throwForce,
      Boolean(activeShape.isMultiShape)
    );

    return activeShape;
  }

  throwAtTarget(target, gestureDistance = this.scaler.x(120), gestureDurationMs = 110) {
    const activeShape = this.getActiveShape();
    if (!activeShape || !activeShape.canReceiveSwipe) return;

    const direction = this.resolveThrowDirection(target);
    if (!direction) return;

    const throwForce = this.calculateThrowForce(direction, gestureDistance, gestureDurationMs);
    activeShape.throwToward(direction, throwForce, Boolean(activeShape.isMultiShape));
    return activeShape;
  }

  resolveThrowDirection(target) {
    const basicDirections = {
      up: { x: 0, y: -1 },
      down: { x: 0, y: 1 },
      left: { x: -1, y: 0 },
      right: { x: 1, y: 0 }
    };

    if (basicDirections[target]) return basicDirections[target];

    const activeShape = this.getActiveShape();
    const receiver = this.arena.findReceiverById(target);
    if (!receiver || !activeShape) return null;

    const aimPoint = this.arena.getReceiverAimPoint(receiver);
    return {
      x: aimPoint.x - activeShape.x,
      y: aimPoint.y - activeShape.y
    };
  }

  calculateSwipeThrowForce(gestureDistance, gestureDurationMs) {
    const gestureForce = (gestureDistance / Math.max(gestureDurationMs, 1)) * this.scaler.x(760);

    return clamp(
      gestureForce,
      this.scaler.x(GAME_CONFIG.minThrowForce),
      this.scaler.x(GAME_CONFIG.maxThrowForce)
    );
  }

  calculateThrowForce(direction, gestureDistance, gestureDurationMs) {
    const directionLength = Math.hypot(direction.x, direction.y) || 1;
    const normalizedY = direction.y / directionLength;
    const gestureForce = (gestureDistance / Math.max(gestureDurationMs, 1)) * this.scaler.x(760);
    const upwardBoost = normalizedY < -0.2 ? this.scaler.x(GAME_CONFIG.upwardThrowBoost) : 0;

    return clamp(
      gestureForce + upwardBoost,
      this.scaler.x(GAME_CONFIG.minThrowForce),
      this.scaler.x(GAME_CONFIG.maxThrowForce)
    );
  }
}
class ReceiverEffectsController {
  constructor() {
    this.permutation = new ReceiverPermutationController({
      initialReceiverColorsByPositionId: DEFAULT_COLOR_LAYOUT,
      initialReceiverShapesByPositionId: DEFAULT_SHAPE_LAYOUT
    });
    this.colorRotation = new ReceiverRotationController({
      initialValuesByPositionId: DEFAULT_COLOR_LAYOUT,
      intervalMs: GAME_CONFIG.receiverRotationIntervalMs,
      durationMs: GAME_CONFIG.receiverRotationDurationMs
    });
    this.shapeRotation = new ReceiverRotationController({
      initialValuesByPositionId: DEFAULT_SHAPE_LAYOUT,
      intervalMs: GAME_CONFIG.shapeRotationIntervalMs,
      durationMs: GAME_CONFIG.shapeRotationDurationMs
    });

    this.lastColorRotationSyncKey = null;
    this.lastShapeRotationSyncKey = null;
    this.hitFeedbacks = [];
  }

  reset() {
    this.permutation.reset();
    this.colorRotation.reset();
    this.shapeRotation.reset();
    this.lastColorRotationSyncKey = null;
    this.lastShapeRotationSyncKey = null;
    this.hitFeedbacks = [];
  }

  stopAll() {
    this.reset();
  }

  stopRotations() {
    this.colorRotation.stop();
    this.shapeRotation.stop();
  }

  syncPermutationToPhase(phase) {
    this.permutation.syncToPhase(phase);
  }

  startPermutation(currentTime, phase, permutationMode) {
    this.permutation.startPermutation(currentTime, phase, permutationMode);
  }

  updatePermutation(currentTime) {
    return this.permutation.update(currentTime);
  }

  get isPermutationAnimating() {
    return this.permutation.isActive;
  }

  updateRotations(currentTime, phase, gameState, rotationMode, permutationMode) {
    const permutationPhase = this.getPhaseWithCurrentPermutationOnly(
      phase,
      permutationMode
    );
    const shouldRunColorRotation =
      gameState === "playing" &&
      this.usesColorRotation(rotationMode, phase.ruleName);

    const shouldRunShapeRotation =
      gameState === "playing" &&
      this.usesShapeRotation(rotationMode, phase.ruleName);

    if (shouldRunColorRotation) {
      this.syncColorRotationIfNeeded(permutationPhase);
    }

    if (shouldRunShapeRotation) {
      this.syncShapeRotationIfNeeded(permutationPhase);
    }

    this.colorRotation.update(currentTime, shouldRunColorRotation);
    this.shapeRotation.update(currentTime, shouldRunShapeRotation);
  }

  startColorRotation(currentTime) {
    this.colorRotation.start(currentTime);
    this.colorRotation.rotateClockwise(currentTime);
  }

  startShapeRotation(currentTime) {
    this.shapeRotation.start(currentTime);
    this.shapeRotation.rotateClockwise(currentTime);
  }

  updateColorRotation(currentTime, shouldRunRotation) {
    this.colorRotation.update(currentTime, shouldRunRotation);
  }

  updateShapeRotation(currentTime, shouldRunRotation) {
    this.shapeRotation.update(currentTime, shouldRunRotation);
  }

  stopColorRotation() {
    this.colorRotation.stop();
  }

  stopShapeRotation() {
    this.shapeRotation.stop();
  }

  syncRotationsToPhase(phase, permutationMode) {
    const permutationPhase = this.getPhaseWithCurrentPermutationOnly(
      phase,
      permutationMode
    );

    this.colorRotation.syncValues(permutationPhase.receiverColorsByPositionId);
    this.shapeRotation.syncValues(permutationPhase.receiverShapesByPositionId);
    this.lastColorRotationSyncKey = this.createRotationSyncKey(
      permutationPhase.receiverColorsByPositionId
    );
    this.lastShapeRotationSyncKey = this.createRotationSyncKey(
      permutationPhase.receiverShapesByPositionId
    );
  }

  syncColorRotationIfNeeded(permutationPhase) {
    const nextSyncKey = this.createRotationSyncKey(
      permutationPhase.receiverColorsByPositionId
    );

    if (this.colorRotation.isActive && this.lastColorRotationSyncKey === nextSyncKey) return;

    this.colorRotation.syncValues(permutationPhase.receiverColorsByPositionId);
    this.lastColorRotationSyncKey = nextSyncKey;
  }

  syncShapeRotationIfNeeded(permutationPhase) {
    const nextSyncKey = this.createRotationSyncKey(
      permutationPhase.receiverShapesByPositionId
    );

    if (this.shapeRotation.isActive && this.lastShapeRotationSyncKey === nextSyncKey) return;

    this.shapeRotation.syncValues(permutationPhase.receiverShapesByPositionId);
    this.lastShapeRotationSyncKey = nextSyncKey;
  }

  getPhaseWithCurrentPermutationOnly(phase, permutationMode = "none") {
    return this.permutation.getPhaseWithCurrentPermutation(
      phase,
      permutationMode
    );
  }

  createRotationSyncKey(valuesByPositionId) {
    return RECEIVER_DEFINITIONS
      .map((receiverDefinition) => `${receiverDefinition.id}:${valuesByPositionId[receiverDefinition.id]}`)
      .join("|");
  }

  getPhaseWithCurrentReceiverState(phase, permutationMode = "none", rotationMode = "none") {
    const receiverPermutationPhase = this.getPhaseWithCurrentPermutationOnly(
      phase,
      permutationMode
    );

    return {
      ...receiverPermutationPhase,
      receiverColorsByPositionId: this.usesColorRotationLayout(
        rotationMode,
        receiverPermutationPhase.ruleName
      )
        ? this.colorRotation.currentValuesByPositionId
        : receiverPermutationPhase.receiverColorsByPositionId,
      receiverShapesByPositionId: this.usesShapeRotationLayout(
        rotationMode,
        receiverPermutationPhase.ruleName
      )
        ? this.shapeRotation.currentValuesByPositionId
        : receiverPermutationPhase.receiverShapesByPositionId
    };
  }

  get animationState() {
    return this.permutation.animationState || this.rotationAnimationState;
  }

  get rotationAnimationState() {
    const previousColorsByPositionId = this.colorRotation.previousValues;
    const previousShapesByPositionId = this.shapeRotation.previousValues;

    if (!previousColorsByPositionId && !previousShapesByPositionId) return null;

    return {
      previousColorsByPositionId,
      previousShapesByPositionId,
      progress: previousColorsByPositionId
        ? this.colorRotation.animationProgress
        : this.shapeRotation.animationProgress
    };
  }

  usesColorRotation(rotationMode, ruleName) {
    return usesColorRotation(rotationMode, ruleName);
  }

  usesShapeRotation(rotationMode, ruleName) {
    return usesShapeRotation(rotationMode, ruleName);
  }

  usesColorRotationLayout(rotationMode, ruleName) {
    return this.usesColorRotation(rotationMode, ruleName);
  }

  usesShapeRotationLayout(rotationMode, ruleName) {
    return this.usesShapeRotation(rotationMode, ruleName);
  }

  usesReceiverRotation(rotationMode) {
    return usesAnyRotation(rotationMode);
  }

  startHitFeedback(receiverId, currentTime) {
    this.hitFeedbacks.push({
      receiverId,
      startedAt: currentTime
    });
  }

  getHitFeedbackByReceiverId(currentTime) {
    this.hitFeedbacks = this.hitFeedbacks.filter(
      (feedback) =>
        currentTime - feedback.startedAt <
        GAME_CONFIG.receiverHitFeedbackDurationMs
    );

    return this.hitFeedbacks.reduce(
      (feedbackByReceiverId, feedback) => {
        const elapsedMs =
          currentTime - feedback.startedAt;

        const progress = clamp(
          elapsedMs / GAME_CONFIG.receiverHitFeedbackDurationMs,
          0,
          1
        );

        // Monte très vite, puis redescend doucement.
        let strength;

        if (progress < 0.3) {
          strength = progress / 0.3;
        } else {
          strength = 1 - (progress - 0.3) / 0.7;
        }

        feedbackByReceiverId[feedback.receiverId] =
          Math.max(
            feedbackByReceiverId[feedback.receiverId] || 0,
            strength
          );

        return feedbackByReceiverId;
      },
      {}
    );
  }

}

class ModifierIntroController {
  constructor(receiverEffects) {
    this.receiverEffects = receiverEffects;
    this.reset();
  }

  reset() {
    this.startedAt = 0;
    this.endsAt = 0;
    this.activeIntro = null;
    this.activeRuleName = null;
    this.hasStartedColorRotation = false;
    this.hasStartedShapeRotation = false;
  }

  shouldStart(previousModifiers, nextModifiers) {
    return Boolean(
      this.getIntroForModifierTransition(
        previousModifiers,
        nextModifiers
      )
    );
  }

  getIntroForModifierTransition(previousModifiers, nextModifiers) {
    return this.getRotationIntroForTransition(
      previousModifiers?.rotation || "none",
      nextModifiers?.rotation || "none"
    );
  }

  getRotationIntroForTransition(previousRotationMode, nextRotationMode) {
    if (previousRotationMode === nextRotationMode) return null;

    const previousCapabilities = this.getRotationCapabilities(previousRotationMode);
    const nextCapabilities = this.getRotationCapabilities(nextRotationMode);
    const addedCapabilities = nextCapabilities.filter(
      (capability) => !previousCapabilities.includes(capability)
    );

    if (addedCapabilities.length === 0) return null;

    if (nextRotationMode === "both" && previousRotationMode === "none") {
      return {
        type: "rotation",
        mode: "both",
        label: "DUAL ROTATION"
      };
    }

    if (nextRotationMode === "rule") {
      return {
        type: "rotation",
        mode: "rule",
        label: "RULE ROTATION"
      };
    }

    if (addedCapabilities.includes("color") && addedCapabilities.includes("shape")) {
      return {
        type: "rotation",
        mode: "both",
        label: "DUAL ROTATION"
      };
    }

    if (addedCapabilities.includes("color")) {
      return {
        type: "rotation",
        mode: "color",
        label: "COLOR ROTATION"
      };
    }

    if (addedCapabilities.includes("shape")) {
      return {
        type: "rotation",
        mode: "shape",
        label: "SHAPE ROTATION"
      };
    }

    return null;
  }

  getRotationCapabilities(rotationMode) {
    if (rotationMode === "color") return ["color"];
    if (rotationMode === "shape") return ["shape"];
    if (rotationMode === "both") return ["color", "shape"];
    if (rotationMode === "rule") return ["rule"];
    return [];
  }

  start(currentTime, intro, activeRuleName) {
    if (!intro) return null;

    this.startedAt = currentTime;
    this.endsAt = currentTime + GAME_CONFIG.modifierIntroDurationMs;
    this.activeIntro = { ...intro };
    this.activeRuleName = activeRuleName;
    this.hasStartedColorRotation = false;
    this.hasStartedShapeRotation = false;

    return "modifierIntro";
  }

  update(currentTime) {
    if (!this.activeIntro) return true;

    const elapsedMs = currentTime - this.startedAt;

    if (elapsedMs >= GAME_CONFIG.modifierIntroEffectDelayMs) {
      this.updateRotationIntro(currentTime);
    }

    return currentTime >= this.endsAt;
  }

  updateRotationIntro(currentTime) {
    if (this.activeIntro?.type !== "rotation") return;

    if (this.shouldDemonstrateColorRotation()) {
      this.updateColorRotationIntro(currentTime);
    }

    if (this.shouldDemonstrateShapeRotation()) {
      this.updateShapeRotationIntro(currentTime);
    }
  }

  shouldDemonstrateColorRotation() {
    return (
      this.activeIntro.mode === "color" ||
      this.activeIntro.mode === "both" ||
      (this.activeIntro.mode === "rule" && this.activeRuleName === "COLOR")
    );
  }

  shouldDemonstrateShapeRotation() {
    return (
      this.activeIntro.mode === "shape" ||
      this.activeIntro.mode === "both" ||
      (this.activeIntro.mode === "rule" && this.activeRuleName === "SHAPE")
    );
  }

  updateColorRotationIntro(currentTime) {
    if (!this.hasStartedColorRotation) {
      this.receiverEffects.startColorRotation(currentTime);
      this.hasStartedColorRotation = true;
    }

    this.receiverEffects.updateColorRotation(currentTime, true);
  }

  updateShapeRotationIntro(currentTime) {
    if (!this.hasStartedShapeRotation) {
      this.receiverEffects.startShapeRotation(currentTime);
      this.hasStartedShapeRotation = true;
    }

    this.receiverEffects.updateShapeRotation(currentTime, true);
  }

  getLines() {
    return [this.activeIntro?.label || ""];
  }
}
class HomeScreen {
  // Accueil « F · Classique » : titre NEON en néon qui s'allume, règle COLOR/SHAPE,
  // et une démo qui joue toute seule (lancer, swipe avec trace, coin qui flashe).
  constructor(scaler) {
    this.scaler = scaler;
    this.hitTargets = {};
    this.introStartTime = null;
    this.lastDrawTime = -Infinity;
    this.demo = { roundIndex: -1, phase: "idle", phaseStart: 0, round: null, trail: [], ruleSwapTime: -Infinity, cornerFlash: {} };
    this.reducedMotion =
      typeof window !== "undefined" &&
      window.matchMedia &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches;

    if (typeof document !== "undefined" && document.fonts) {
      document.fonts.load("800 40px Orbitron");
      document.fonts.load("600 40px Orbitron");
    }
  }

  static PLAY_HINT = window.matchMedia("(pointer: coarse)").matches ? "TAP TO PLAY" : "CLICK TO PLAY";

  static DEMO_ROUNDS = [
    { rule: "COLOR", shape: "star", color: "blue", corner: "bottomLeft" },
    { rule: "SHAPE", shape: "star", color: "blue", corner: "topRight" },
    { rule: "COLOR", shape: "circle", color: "green", corner: "topLeft" },
    { rule: "SHAPE", shape: "circle", color: "green", corner: "bottomRight" },
    { rule: "COLOR", shape: "triangle", color: "yellow", corner: "bottomRight" },
    { rule: "SHAPE", shape: "triangle", color: "yellow", corner: "topLeft" }
  ];

  static TITLE_LETTERS = [
    { letter: "N", color: "red", delayMs: 150 },
    { letter: "E", color: "green", delayMs: 450 },
    { letter: "O", color: "yellow", delayMs: 300 },
    { letter: "N", color: "blue", delayMs: 600 }
  ];

  draw(context, currentTime) {
    // L'intro (allumage + démo) repart à chaque retour sur l'accueil.
    if (currentTime - this.lastDrawTime > 300) {
      this.restartIntro(currentTime);
    }
    this.lastDrawTime = currentTime;

    const layout = this.getLayout();
    this.updateDemo(currentTime, layout);

    this.drawBorder(context);
    this.drawCornerShapes(context, currentTime);
    this.drawBestScore(context, layout);
    this.drawLogo(context, currentTime, layout);
    this.drawRuleWord(context, currentTime, layout);
    this.drawTrail(context, currentTime);
    this.drawDemoShape(context, currentTime, layout);
    this.drawHint(context, currentTime, layout);
  }

  restartIntro(currentTime) {
    this.introStartTime = currentTime;
    this.demo.roundIndex = -1;
    this.demo.phase = "idle";
    this.demo.phaseStart = currentTime;
    this.demo.round = null;
    this.demo.trail = [];
    this.demo.cornerFlash = {};
  }

  getLayout() {
    const centerX = this.scaler.canvasWidth / 2;
    const extraHeight = this.getResponsiveExtraHeight();
    const designHeight = this.scaler.designHeight;

    return {
      centerX,
      bestLabelY: this.scaler.y(104),
      bestScoreY: this.scaler.y(140),
      logoY: this.scaler.y(250 + extraHeight * 0.15),
      subtitleY: this.scaler.y(326 + extraHeight * 0.15),
      ruleY: this.scaler.y(476 + extraHeight * 0.35),
      demoRestY: this.scaler.y(612 + extraHeight * 0.5),
      demoStartY: this.scaler.y(designHeight + 60),
      hintY: this.scaler.y(designHeight - 270)
    };
  }

  getResponsiveExtraHeight() {
    return Math.max(this.scaler.designHeight - this.scaler.baseDesignHeight, 0);
  }

  getCornerPositions() {
    const layout = this.getArenaLikeLayout();
    const insetX = this.scaler.x(85);
    const insetY = this.scaler.y(100);
    const leftX = layout.outerX + insetX;
    const rightX = layout.outerX + layout.outerWidth - insetX;
    const topY = layout.outerY + insetY;
    const bottomY = layout.outerY + layout.outerHeight - insetY;

    return {
      topLeft: { x: leftX, y: topY, shape: "triangle", color: NEON_COLORS.green },
      topRight: { x: rightX, y: topY, shape: "star", color: NEON_COLORS.red },
      bottomLeft: { x: leftX, y: bottomY, shape: "square", color: NEON_COLORS.blue },
      bottomRight: { x: rightX, y: bottomY, shape: "circle", color: NEON_COLORS.yellow }
    };
  }

  // --- Démo automatique -----------------------------------------------------

  updateDemo(currentTime, layout) {
    const demo = this.demo;
    const elapsed = currentTime - demo.phaseStart;

    if (this.reducedMotion) {
      demo.round = HomeScreen.DEMO_ROUNDS[0];
      demo.phase = "hold";
      return;
    }

    if (demo.phase === "idle" && currentTime - this.introStartTime > 900) {
      this.nextDemoRound(currentTime);
    } else if (demo.phase === "toss" && elapsed >= 620) {
      this.setDemoPhase("hold", currentTime);
    } else if (demo.phase === "hold" && elapsed >= 750) {
      this.setDemoPhase("swipe", currentTime);
    } else if (demo.phase === "swipe") {
      const position = this.getDemoShapePosition(currentTime, layout);
      demo.trail.push({ x: position.x, y: position.y, time: currentTime, color: NEON_COLORS[demo.round.color] });

      if (elapsed >= 230) {
        demo.cornerFlash[demo.round.corner] = currentTime;
        this.setDemoPhase("rest", currentTime);
      }
    } else if (demo.phase === "rest" && elapsed >= 360) {
      this.nextDemoRound(currentTime);
    }
  }

  nextDemoRound(currentTime) {
    const demo = this.demo;
    const previousRule = demo.round ? demo.round.rule : null;
    demo.roundIndex = (demo.roundIndex + 1) % HomeScreen.DEMO_ROUNDS.length;
    demo.round = HomeScreen.DEMO_ROUNDS[demo.roundIndex];

    if (demo.round.rule !== previousRule) {
      demo.ruleSwapTime = currentTime;
    }

    this.setDemoPhase("toss", currentTime);
  }

  setDemoPhase(phase, currentTime) {
    this.demo.phase = phase;
    this.demo.phaseStart = currentTime;
  }

  getDemoShapePosition(currentTime, layout) {
    const demo = this.demo;
    const elapsed = currentTime - demo.phaseStart;
    const centerX = layout.centerX;
    const restY = layout.demoRestY;

    if (demo.phase === "toss") {
      const eased = 1 - Math.pow(1 - Math.min(elapsed / 620, 1), 3);
      return {
        x: centerX,
        y: layout.demoStartY + (restY - layout.demoStartY) * eased,
        scale: 1,
        rotation: -1.05 * (1 - eased),
        opacity: 1
      };
    }

    if (demo.phase === "hold") {
      const wave = this.reducedMotion ? 0 : Math.sin(Math.min(elapsed / 750, 1) * Math.PI);
      return { x: centerX, y: restY - wave * this.scaler.y(8), scale: 1 + wave * 0.05, rotation: 0, opacity: 1 };
    }

    if (demo.phase === "swipe") {
      const progress = Math.min(elapsed / 230, 1);
      const eased = progress * progress;
      const target = this.getCornerPositions()[demo.round.corner];
      return {
        x: centerX + (target.x - centerX) * eased,
        y: restY + (target.y - restY) * eased,
        scale: 1 - 0.45 * eased,
        rotation: 0,
        opacity: 1
      };
    }

    return null;
  }

  drawDemoShape(context, currentTime, layout) {
    const round = this.demo.round;
    if (!round) return;

    const position = this.getDemoShapePosition(currentTime, layout);
    if (!position) return;

    const color = NEON_COLORS[round.color];
    const radius = this.scaler.x(GAME_CONFIG.shapeRadius) * position.scale;

    context.save();
    context.translate(position.x, position.y);
    context.rotate(position.rotation);
    ShapeRenderer.draw(context, { x: 0, y: 0 }, round.shape, color, radius, position.opacity, 1.6);
    context.restore();
  }

  drawTrail(context, currentTime) {
    const lifeMs = 380;
    const trail = this.demo.trail.filter(point => currentTime - point.time < lifeMs);
    this.demo.trail = trail;
    if (trail.length < 2) return;

    context.save();
    context.globalCompositeOperation = "lighter";
    context.lineCap = "round";

    for (let index = 1; index < trail.length; index += 1) {
      const from = trail[index - 1];
      const to = trail[index];
      const life = Math.max(1 - (currentTime - to.time) / lifeMs, 0);

      context.strokeStyle = to.color;
      context.shadowColor = to.color;
      context.shadowBlur = this.scaler.x(18);
      context.globalAlpha = life * 0.9;
      context.lineWidth = this.scaler.x(3 + 11 * life);
      context.beginPath();
      context.moveTo(from.x, from.y);
      context.lineTo(to.x, to.y);
      context.stroke();
    }

    context.restore();
  }

  // --- Textes -----------------------------------------------------------------

  drawLogo(context, currentTime, layout) {
    const letters = HomeScreen.TITLE_LETTERS;
    const fontSize = this.scaler.x(86);
    const tracking = fontSize * 0.12;
    const sinceIntro = currentTime - this.introStartTime;

    context.save();
    context.font = `400 ${fontSize}px Orbitron`;
    context.textBaseline = "middle";
    context.textAlign = "left";

    const widths = letters.map(item => context.measureText(item.letter).width);
    const totalWidth = widths.reduce((sum, width) => sum + width, 0) + tracking * (letters.length - 1);
    let x = layout.centerX - totalWidth / 2;

    letters.forEach((item, index) => {
      const alpha = this.reducedMotion ? 1 : this.getIgnitionAlpha(sinceIntro - item.delayMs);
      if (alpha > 0) {
        this.drawNeonTubeLetter(context, item.letter, x, layout.logoY, NEON_COLORS[item.color], alpha);
      }
      x += widths[index] + tracking;
    });

    context.restore();

    this.drawTrackedText(context, "SWIPE", layout.centerX, layout.subtitleY, {
      fontSize: this.scaler.x(21),
      fontFamily: "Orbitron",
      fontWeight: 600,
      tracking: this.scaler.x(13),
      shadowColor: "rgba(255, 255, 255, 0.55)",
      shadowBlur: this.scaler.x(10)
    });
  }

  // Allumage d'un tube néon : quelques ratés puis stable (1,1 s).
  getIgnitionAlpha(elapsedMs) {
    if (elapsedMs <= 0) return 0;
    const progress = elapsedMs / 1100;
    const keyframes = [
      [0, 0], [0.08, 0.9], [0.12, 0.1], [0.2, 0.8], [0.24, 0.2],
      [0.34, 1], [0.4, 0.55], [0.46, 1]
    ];
    if (progress >= 0.46) return 1;

    for (let index = 1; index < keyframes.length; index += 1) {
      const [endProgress, endAlpha] = keyframes[index];
      const [startProgress, startAlpha] = keyframes[index - 1];
      if (progress <= endProgress) {
        const local = (progress - startProgress) / (endProgress - startProgress);
        return startAlpha + (endAlpha - startAlpha) * local;
      }
    }
    return 1;
  }

  // Halo coloré en plusieurs passes, puis un cœur clair : l'effet tube néon.
  drawNeonTubeLetter(context, letter, x, y, color, alpha) {
    context.save();
    context.globalAlpha = alpha;
    context.globalCompositeOperation = "lighter";
    context.fillStyle = color;
    context.shadowColor = color;

    [this.scaler.x(64), this.scaler.x(30), this.scaler.x(12)].forEach(blur => {
      context.shadowBlur = blur;
      context.fillText(letter, x, y);
    });

    context.globalCompositeOperation = "source-over";
    context.shadowBlur = this.scaler.x(3);
    context.shadowColor = "#ffffff";
    context.fillStyle = HomeScreen.mixWithWhite(color, 0.18);
    context.fillText(letter, x, y);
    context.restore();
  }

  static mixWithWhite(hexColor, whiteAmount) {
    const value = parseInt(hexColor.slice(1), 16);
    const channels = [(value >> 16) & 255, (value >> 8) & 255, value & 255];
    const mixed = channels.map(channel => Math.round(channel + (255 - channel) * whiteAmount));
    return `rgb(${mixed.join(", ")})`;
  }

  drawRuleWord(context, currentTime, layout) {
    const round = this.demo.round || HomeScreen.DEMO_ROUNDS[0];
    if (!this.demo.round && !this.reducedMotion) return;

    const swapProgress = Math.min((currentTime - this.demo.ruleSwapTime) / 450, 1);
    const eased = 1 - Math.pow(1 - swapProgress, 3);
    const scale = this.reducedMotion ? 1 : 1.35 - 0.35 * eased;

    context.save();
    context.globalAlpha = this.reducedMotion ? 1 : eased;
    context.translate(layout.centerX, layout.ruleY);
    context.scale(scale, scale);
    this.drawTrackedText(context, round.rule, 0, 0, {
      fontSize: this.scaler.x(29),
      fontFamily: "Orbitron",
      fontWeight: 800,
      tracking: this.scaler.x(9),
      shadowColor: "rgba(255, 255, 255, 0.35)",
      shadowBlur: this.scaler.x(8)
    });
    context.restore();
  }

  drawHint(context, currentTime, layout) {
    const breathe = this.reducedMotion ? 1 : 0.725 + 0.275 * Math.sin((currentTime / 2400) * Math.PI * 2);

    context.save();
    context.globalAlpha = breathe;
    this.drawTrackedText(context, HomeScreen.PLAY_HINT, layout.centerX, layout.hintY, {
      fontSize: this.scaler.text(20),
      fontFamily: "Orbitron",
      fontWeight: 600,
      tracking: this.scaler.x(6),
      shadowColor: "rgba(255, 255, 255, 0.4)",
      shadowBlur: this.scaler.x(6)
    });
    context.restore();
  }

  // Record du joueur, ou score de l'ami qui a envoyé le lien de défi.
  drawBestScore(context, layout) {
    const challengeScore = Platform.challengeScore;
    const isChallenged = challengeScore > Save.data.best;
    const score = isChallenged ? challengeScore : Save.data.best;
    if (score === 0) return;

    this.drawTrackedText(context, isChallenged ? "BEAT" : "BEST", layout.centerX, layout.bestLabelY, {
      fontSize: this.scaler.text(16),
      fontFamily: "Orbitron",
      fontWeight: 600,
      tracking: this.scaler.x(5.5),
      fillStyle: "#a3b0c4",
      shadowBlur: 0
    });

    this.drawTrackedText(context, String(score), layout.centerX, layout.bestScoreY, {
      fontSize: this.scaler.x(36),
      fontFamily: "Orbitron",
      fontWeight: 600,
      tracking: this.scaler.x(1),
      shadowColor: "rgba(255, 255, 255, 0.35)",
      shadowBlur: this.scaler.x(6)
    });
  }

  drawBorder(context) {
    const layout = this.getArenaLikeLayout();
    const middleX = layout.outerX + layout.outerWidth / 2;
    const rightX = layout.outerX + layout.outerWidth;
    const bottomY = layout.outerY + layout.outerHeight;

    this.drawBorderSegment(context, NEON_COLORS.green, (ctx) => {
      ctx.moveTo(middleX, layout.outerY + layout.railSize / 2);
      ctx.lineTo(layout.outerX + layout.cornerRadius, layout.outerY + layout.railSize / 2);
      ctx.quadraticCurveTo(layout.outerX + layout.railSize / 2, layout.outerY + layout.railSize / 2, layout.outerX + layout.railSize / 2, layout.outerY + layout.cornerRadius);
      ctx.lineTo(layout.outerX + layout.railSize / 2, layout.outerY + layout.outerHeight / 2);
    });

    this.drawBorderSegment(context, NEON_COLORS.red, (ctx) => {
      ctx.moveTo(middleX, layout.outerY + layout.railSize / 2);
      ctx.lineTo(rightX - layout.cornerRadius, layout.outerY + layout.railSize / 2);
      ctx.quadraticCurveTo(rightX - layout.railSize / 2, layout.outerY + layout.railSize / 2, rightX - layout.railSize / 2, layout.outerY + layout.cornerRadius);
      ctx.lineTo(rightX - layout.railSize / 2, layout.outerY + layout.outerHeight / 2);
    });

    this.drawBorderSegment(context, NEON_COLORS.blue, (ctx) => {
      ctx.moveTo(layout.outerX + layout.railSize / 2, layout.outerY + layout.outerHeight / 2);
      ctx.lineTo(layout.outerX + layout.railSize / 2, bottomY - layout.cornerRadius);
      ctx.quadraticCurveTo(layout.outerX + layout.railSize / 2, bottomY - layout.railSize / 2, layout.outerX + layout.cornerRadius, bottomY - layout.railSize / 2);
      ctx.lineTo(middleX, bottomY - layout.railSize / 2);
    });

    this.drawBorderSegment(context, NEON_COLORS.yellow, (ctx) => {
      ctx.moveTo(rightX - layout.railSize / 2, layout.outerY + layout.outerHeight / 2);
      ctx.lineTo(rightX - layout.railSize / 2, bottomY - layout.cornerRadius);
      ctx.quadraticCurveTo(rightX - layout.railSize / 2, bottomY - layout.railSize / 2, rightX - layout.cornerRadius, bottomY - layout.railSize / 2);
      ctx.lineTo(middleX, bottomY - layout.railSize / 2);
    });
  }

  getArenaLikeLayout() {
    return {
      outerX: this.scaler.x(2),
      outerY: this.scaler.y(52),
      outerWidth: this.scaler.x(536),
      outerHeight: this.scaler.y(this.scaler.designHeight - 54),
      railSize: this.scaler.x(48),
      cornerRadius: this.scaler.x(150)
    };
  }

  drawBorderSegment(context, color, drawPath) {
    context.save();
    context.lineCap = "round";
    context.lineJoin = "round";
    context.shadowColor = color;
    context.shadowBlur = this.scaler.x(28);
    context.strokeStyle = color;
    context.lineWidth = this.scaler.x(7);
    context.globalCompositeOperation = "lighter";
    context.beginPath();
    drawPath(context);
    context.stroke();
    context.restore();
  }


  drawCornerShapes(context, currentTime) {
    const iconRadius = this.scaler.x(20);
    const floatAmount = this.scaler.y(6);
    const speed = 550;
    const corners = this.getCornerPositions();

    Object.entries(corners).forEach(([cornerName, corner], index) => {
      const offset = this.reducedMotion ? 0 : Math.sin(currentTime / speed + index * 1.5) * floatAmount;
      const flashAge = currentTime - (this.demo.cornerFlash[cornerName] ?? -Infinity);
      const flash = flashAge < 320 ? 1 - flashAge / 320 : 0;

      ShapeRenderer.draw(
        context,
        { x: corner.x, y: corner.y + offset },
        corner.shape,
        corner.color,
        iconRadius * (1 + flash * 0.18),
        0.9 + flash * 0.1,
        1.25 + flash * 2.2,
        1 + flash * 0.8
      );
    });
  }

  drawTrackedText(context, text, centerX, y, options = {}) {
    const {
      fontSize = 40,
      fontFamily = "Orbitron",
      fontWeight = 400,
      tracking = 10,
      fillStyle = "#ffffff",
      shadowColor = "rgba(255,255,255,0.5)",
      shadowBlur = 10
    } = options;

    context.save();
    context.font = `${fontWeight} ${fontSize}px ${fontFamily}`;
    context.textBaseline = "middle";
    context.textAlign = "left";
    context.fillStyle = fillStyle;
    context.shadowColor = shadowColor;
    context.shadowBlur = shadowBlur;

    const letters = text.split("");
    const widths = letters.map(letter => context.measureText(letter).width);
    const totalWidth =
      widths.reduce((sum, width) => sum + width, 0) + tracking * (letters.length - 1);

    let x = centerX - totalWidth / 2;

    letters.forEach((letter, index) => {
      context.fillText(letter, x, y);
      x += widths[index] + tracking;
    });

    context.restore();
  }
}

class InputController {
  constructor(canvas, game) {
    this.canvas = canvas;
    this.game = game;
    this.activeSwipeGesture = null;

    this.canvas.addEventListener("pointerdown", (event) => this.handlePointerDown(event));
    this.canvas.addEventListener("pointermove", (event) => this.handlePointerMove(event));
    this.canvas.addEventListener("pointerup", (event) => this.handlePointerUp(event));
    this.canvas.addEventListener("pointercancel", () => this.cancelSwipe());
    window.addEventListener("keydown", (event) => this.handleKeyDown(event));
  }

  handlePointerDown(event) {
    event.preventDefault();
    SoundManager.unlock();

    if (GameClock.isPaused) {
      this.game.resumeFromPause();
      return;
    }

    if (this.game.isWaitingToStart()) {
      this.game.reset();
      return;
    }

    if (!this.game.canReceiveInput()) return;

    const startPoint = this.getCanvasPoint(event);
    if (!this.game.prepareSwipeFromPoint(startPoint)) return;

    this.activeSwipeGesture = new SwipeGesture(event.pointerId, startPoint);
    this.canvas.setPointerCapture(event.pointerId);
  }

  handlePointerMove(event) {
    if (!this.isEventFromActivePointer(event)) return;

    event.preventDefault();
    this.activeSwipeGesture.update(this.getCanvasPoint(event));

    // La forme part dès que le doigt a assez glissé, sans attendre qu'il se lève.
    const triggerDistance = this.game.scaler.x(GAME_CONFIG.swipeTriggerDistance);
    if (this.activeSwipeGesture.distance >= triggerDistance) {
      this.finishSwipe();
    }
  }

  handlePointerUp(event) {
    if (!this.isEventFromActivePointer(event)) return;

    event.preventDefault();
    this.activeSwipeGesture.update(this.getCanvasPoint(event));

    if (this.activeSwipeGesture.distance < this.game.scaler.x(GAME_CONFIG.minSwipeDistance)) {
      this.activeSwipeGesture = null;
      this.game.throwActiveShapeAtPoint(this.getCanvasPoint(event));
      return;
    }
    this.finishSwipe();
  }

  finishSwipe() {
    const finishedGesture = this.activeSwipeGesture;
    this.activeSwipeGesture = null;
    this.game.throwActiveShapeFromSwipe(finishedGesture);
  }

  handleKeyDown(event) {
    // Un menu ouvert garde le clavier pour lui (Tab, Entrée, Échap).
    if (event.repeat || Ui.isPanelOpen) return;
    SoundManager.unlock();

    if (GameClock.isPaused) {
      if (["Space", "Enter", "Escape", "KeyP"].includes(event.code)) {
        this.game.resumeFromPause();
        event.preventDefault();
      }
      return;
    }

    if ((event.code === "Escape" || event.code === "KeyP") && this.game.isInRun) {
      this.game.pauseForBackground();
      event.preventDefault();
      return;
    }

    if (event.code === "Space") {
      this.game.startOrRestartFromKeyboard();
      event.preventDefault();
      return;
    }

    const target = KEYBOARD_TARGETS[event.code];
    if (!target) return;
    event.preventDefault();

    if (["up", "down", "left", "right"].includes(target)) {
      this.pressDirection(target);
    } else {
      this.game.throwActiveShapeAtTarget(target);
    }
  }

  // Flèches : haut + gauche ensemble visent le coin. Seule, une flèche ne tire droit
  // que si les murs bougent ; sinon elle viserait la jonction entre deux murs.
  pressDirection(direction) {
    const isVertical = direction === "up" || direction === "down";
    clearTimeout(this.directionTimerId);
    this.pendingDirections = {
      ...(this.pendingDirections || {}),
      [isVertical ? "vertical" : "horizontal"]: direction
    };

    const { vertical, horizontal } = this.pendingDirections;
    if (vertical && horizontal) {
      this.pendingDirections = {};
      this.game.throwActiveShapeAtTarget(
        `${vertical === "up" ? "top" : "bottom"}${horizontal === "left" ? "Left" : "Right"}`
      );
      return;
    }

    this.directionTimerId = setTimeout(() => {
      this.pendingDirections = {};
      const { slide, flow, scatter, pendulum } = this.game.activeModifiers;
      if (slide || flow || scatter || pendulum) this.game.throwActiveShapeAtTarget(direction);
    }, 90);
  }

  cancelSwipe() {
    this.activeSwipeGesture = null;
  }

  isEventFromActivePointer(event) {
    return this.activeSwipeGesture && this.activeSwipeGesture.pointerId === event.pointerId;
  }

  getCanvasPoint(event) {
    const canvasBounds = this.canvas.getBoundingClientRect();
    return {
      x: event.clientX - canvasBounds.left - this.game.scaler.bleed,
      y: event.clientY - canvasBounds.top
    };
  }
}

class NeonSwipeGame {
  constructor({ canvas, context }) {
    this.canvas = canvas;
    this.context = context;
    this.scaler = new GeometryScaler(
      GAME_CONFIG.designWidth,
      GAME_CONFIG.designHeight,
      GAME_CONFIG.maxResponsiveDesignHeight
    );
    this.arena = new Arena(this.scaler, RECEIVER_DEFINITIONS);
    this.homeScreen = new HomeScreen(this.scaler);
    this.feedback = new FeedbackLayer(this.scaler);
    this.rules = new GameRules(this.arena);
    this.dynamicRuleSequence = new DynamicRuleSequenceController();
    this.receiverEffects = new ReceiverEffectsController();
    this.modifierIntro = new ModifierIntroController(
      this.receiverEffects
    );
    this.blinkController = new BlinkController({
      visibleDurationMs: GAME_CONFIG.blinkVisibleDurationMs,
      neutralDurationMs: GAME_CONFIG.blinkNeutralDurationMs
    });
    this.pulseController = new PulseController({
      cycleDurationMs: GAME_CONFIG.pulseCycleDurationMs,
      minLengthMultiplier: GAME_CONFIG.pulseMinLengthMultiplier
    });
    this.waveController = new WaveController({
      cycleDurationMs: GAME_CONFIG.waveCycleDurationMs,
      minLengthMultiplier: GAME_CONFIG.waveMinLengthMultiplier
    });
    this.flowController = new FlowController({
      cycleDurationMs: GAME_CONFIG.flowCycleDurationMs,
      minLengthMultiplier: GAME_CONFIG.flowMinLengthMultiplier
    });
    this.pendulumController = new PendulumController({
      cycleDurationMs: GAME_CONFIG.pendulumCycleDurationMs
    });
    this.scatterController = new ScatterController();
    this.spawnController = new SpawnController(this);
    this.challengeManager = new ChallengeManager();
    this.throwController = new ThrowController({
      scaler: this.scaler,
      arena: this.arena,
      getActiveShape: () => this.activeShape
    });
    this.particleSystem = new ParticleSystem(this.scaler);
    this.stateController = new GameStateController("ready");
    this.inputController = new InputController(this.canvas, this);

    this.score = 0;
    this.runReceiverColorsByPositionId = { ...DEFAULT_COLOR_LAYOUT };
    this.runReceiverShapesByPositionId = { ...DEFAULT_SHAPE_LAYOUT };
    this.lastAnimationTime = 0;
    this.centerMessage = "SWIPE";
    this.centerMessageUntil = 0;
    this.pixelRatio = Math.min(window.devicePixelRatio || 1, 2);
    this.slowFrameCount = 0;
    this.gameOverStartedAt = 0;
    this.runSummary = null;
    this.stageIndex = 0;
    this.activeShapeRuleName = null;
    this.pendingModifierIntro = null;
    this.deferredNextChallengeBoundaryPhase = null;
    this.movingReceiverOffset = 0;
    this.flowToShortSlideTransition = null;

  }

  start() {
    this.resize();
    this.showWaitingScreen();
    requestAnimationFrame((time) => this.gameLoop(time));

    document.addEventListener("visibilitychange", () => {
      if (document.hidden) this.pauseForBackground();
    });
    window.addEventListener("pagehide", () => this.pauseForBackground());
    window.addEventListener("resize", () => this.resize());
    window.visualViewport?.addEventListener?.("resize", () => this.resize());
  }

  resize() {
    const viewportSize = this.getViewportSize();
    const cssSize = this.scaler.getCssSizeForViewport(
      viewportSize.width,
      viewportSize.height,
      GAME_CONFIG.maxCanvasCssWidth
    );
    const bleed = Math.min(
      (viewportSize.width - cssSize.width) / 2,
      (cssSize.width / GAME_CONFIG.designWidth) * GAME_CONFIG.arenaBleed
    );

    this.scaler.updateFromCanvas(this.canvas, cssSize, bleed, this.pixelRatio);
    this.context.setTransform(this.pixelRatio, 0, 0, this.pixelRatio, bleed * this.pixelRatio, 0);
    Ui.layout(this.getArenaRect());
  }

  // Rectangle de l'arène dans la page, en pixels CSS (menus et décor s'y accrochent).
  getArenaRect() {
    const canvasBounds = this.canvas.getBoundingClientRect();
    return {
      left: canvasBounds.left + this.scaler.bleed,
      top: canvasBounds.top + this.scaler.y(76),
      width: this.scaler.canvasWidth,
      height: this.scaler.canvasHeight - this.scaler.y(102),
      radius: this.scaler.x(126),
      scale: this.scaler.scale
    };
  }

  // Machine lente : on baisse la résolution du canvas plutôt que la fluidité.
  watchFrameRate() {
    const realNow = performance.now();
    const frameMs = realNow - (this.lastFrameAt ?? realNow);
    this.lastFrameAt = realNow;
    if (frameMs === 0 || frameMs > 250 || document.hidden) return;

    this.slowFrameCount = Math.max(this.slowFrameCount + (frameMs > 24 ? 1 : -0.5), 0);
    if (this.slowFrameCount < 60 || this.pixelRatio <= 1) return;
    this.pixelRatio = Math.max(this.pixelRatio - 0.5, 1);
    this.slowFrameCount = 0;
    this.resize();
  }

  // Taille disponible = intérieur de .game-shell, dont le padding vaut la safe area
  // (encoche, Dynamic Island, barre d'accueil).
  getViewportSize() {
    const shell = this.canvas.parentElement;

    if (shell) {
      const shellStyle = getComputedStyle(shell);
      const horizontalPadding =
        parseFloat(shellStyle.paddingLeft) + parseFloat(shellStyle.paddingRight);
      const verticalPadding =
        parseFloat(shellStyle.paddingTop) + parseFloat(shellStyle.paddingBottom);

      return {
        width: shell.clientWidth - horizontalPadding,
        height: shell.clientHeight - verticalPadding
      };
    }

    return {
      width: window.visualViewport?.width ?? window.innerWidth,
      height: window.visualViewport?.height ?? window.innerHeight
    };
  }

  createRandomRunReceiverLayouts() {
    this.runReceiverColorsByPositionId = createRandomReceiverLayout(AVAILABLE_COLOR_IDS);
    this.runReceiverShapesByPositionId = createRandomReceiverLayout(AVAILABLE_SHAPES);
  }


  // Lance une partie : "classic" ou "daily" (isPractice : Daily sans enjeu).
  reset(mode = "classic", isPractice = false) {
    if (mode === "daily") {
      Progression.startDaily(Meta.refreshDaily().key);
    } else {
      Progression.startClassic();
      Tutorial.start();
    }
    Meta.startRun(mode, isPractice);
    this.clearAllPendingSpawnTimeouts();
    this.receiverEffects.reset();
    this.dynamicRuleSequence.reset();
    this.blinkController.reset();
    this.pulseController.reset();
    this.waveController.reset();
    this.flowController.reset();
    this.pendulumController.reset();
    this.scatterController.reset();
    this.score = TEST_START_SCORE;
    this.createRandomRunReceiverLayouts();
    this.state = "playing";
    this.resetRuntimeState();
    this.movingReceiverOffset = 0;
    this.receiverEffects.syncPermutationToPhase(this.currentPhase);
    this.receiverEffects.syncRotationsToPhase(
      this.currentPhase,
      this.activeModifiers.permutation
    );
    this.clearCurrentChallenge();
    this.activeShapeRuleName = null;
    this.pendingModifierIntro = null;
    this.deferredNextChallengeBoundaryPhase = null;
    this.particleSystem.clear();
    this.gameOverStartedAt = 0;
    this.runSummary = null;
    this.feedback.clear();
    this.showCenterMessage("COLOR", 1100);
    this.stageIndex = Progression.getStage(this.score).index;
    if (mode === "daily") {
      this.feedback.announce(Progression.dailyTwist.name, Progression.dailyTwist.hint);
    }
    this.updateMusic();
    Music.openFilter();
    Ui.showGame();
    Platform.gameplayStart();

    if (this.activeModifiers.scatter) {
      this.scatterController.randomize(this.arena);
    }

    this.spawnNextChallenge();
  }

  showWaitingScreen() {
    this.clearAllPendingSpawnTimeouts();
    this.receiverEffects.reset();
    this.dynamicRuleSequence.reset();
    this.blinkController.reset();
    this.pulseController.reset();
    this.waveController.reset();
    this.flowController.reset();
    this.pendulumController.reset();
    this.scatterController.reset();
    this.score = 0;
    this.runReceiverColorsByPositionId = { ...DEFAULT_COLOR_LAYOUT };
    this.runReceiverShapesByPositionId = { ...DEFAULT_SHAPE_LAYOUT };
    this.state = "waiting";
    this.resetRuntimeState();
    this.movingReceiverOffset = 0;
    this.clearCurrentChallenge();
    this.activeShapeRuleName = null;
    this.pendingModifierIntro = null;
    this.deferredNextChallengeBoundaryPhase = null;
    this.particleSystem.clear();
    this.gameOverStartedAt = 0;
    this.runSummary = null;
    this.feedback.clear();
    this.centerMessage = "";
    this.centerMessageUntil = Infinity;
    Progression.startClassic();
    Music.setIntensity(0);
    Music.openFilter();
    Ui.showHome();
  }

  updateMusic() {
    const stageIndex = Progression.mode === "daily" ? this.stageIndex + 1 : this.stageIndex;
    Music.setIntensity(clamp(stageIndex, 1, 3));
  }

  gameLoop() {
    const currentTime = GameClock.now();
    const deltaSeconds = Math.min((currentTime - this.lastAnimationTime) / 1000 || 0, 0.033);
    this.lastAnimationTime = currentTime;

    // Téléphone en paysage : l'écran CSS « ROTATE YOUR PHONE » couvre le jeu,
    // on met la partie en pause pour qu'elle attende le retour en portrait.
    if (this.isPhoneInLandscape()) {
      this.pauseForBackground();
    }

    this.watchFrameRate();
    Ui.backdrop.draw(this.isWaitingToStart());

    if (GameClock.isPaused) {
      this.draw(currentTime);
      requestAnimationFrame(() => this.gameLoop());
      return;
    }

    GameClock.tick();

    if (this.state === "playing") {
      this.updateReceiverRotations(currentTime);
      this.updateReceiverPermutation(currentTime);
      this.updateMovingReceiverTracks(deltaSeconds);
      this.updateActiveShape(deltaSeconds);
    } else if (this.state === "receiverPermutation") {
      this.updateReceiverPermutation(currentTime);
      this.updateMovingReceiverTracks(deltaSeconds);
      this.updateActiveShape(deltaSeconds);
    } else if (this.isShowingModifierIntro) {
      this.updateModifierIntro(currentTime);
    } else {
      this.updateReceiverRotations(currentTime);
    }

    this.particleSystem.update(deltaSeconds);
    this.feedback.update(deltaSeconds);
    this.draw(currentTime);

    if (this.runSummary && currentTime - this.gameOverStartedAt >= this.getGameOverHoldDurationMs()) {
      Ui.showGameOver(this.runSummary);
      this.runSummary = null;
    }
    requestAnimationFrame(() => this.gameLoop());
  }

  isPhoneInLandscape() {
    return window.matchMedia(
      "(orientation: landscape) and (pointer: coarse) and (max-height: 440px)"
    ).matches;
  }

  get isInRun() {
    return !this.isWaitingToStart() && this.state !== "ended";
  }

  // Pause seulement en pleine partie (ni accueil, ni game over).
  pauseForBackground() {
    if (!this.isInRun || GameClock.isPaused) return;
    this.inputController?.cancelSwipe();
    GameClock.pause();
    SoundManager.suspend();
    Platform.gameplayStop();
    Ui.showPause();
  }

  resumeFromPause() {
    GameClock.resume();
    this.lastAnimationTime = GameClock.now();
    SoundManager.resume();
    Platform.gameplayStart();
    Ui.showGame();
  }

  updateActiveShape(deltaSeconds) {
    if (this.activeChallengeUsesMultipleShapes) {
      this.updateMultiShapes(deltaSeconds);
      return;
    }

    if (this.currentShapes.length === 0) return;

    this.currentShapes.forEach((shape) => {
      if (shape.state === "resolved" || Tutorial.isHolding(shape)) return;
      shape.update(
        deltaSeconds,
        shape.upwardGravity,
        shape.downwardGravity
      );
    });

    // Point de départ du chrono PERFECT : la forme est visible et jouable.
    this.currentShapes.forEach((shape) => {
      if (shape.readyAt === null && shape.canReceiveSwipe && shape.spawnAnimationStartedAt !== null) {
        shape.readyAt = GameClock.now();
      }
    });

    for (const shape of this.currentShapes) {
      if (shape.state === "resolved") continue;

      const touchedReceiver = this.arena.findReceiverHitByShape(
        shape,
        this.getCollisionPhaseForShape(shape),
        this.getModifierVisualState(GameClock.now())
      );
      if (touchedReceiver) {
        this.resolveReceiverTouch(shape, touchedReceiver);
        return;
      }

      if (shape.isBelowScreen(this.scaler.canvasHeight, this.scaler.y(28))) {
        if (shape.isVoid && !shape.hasBeenThrown) {
          this.resolveIgnoredVoidShape(shape);
          return;
        }

        this.endGame(this.buildDeathReveal(shape));
        return;
      }
    }
  }

  spawnNextChallenge() {

    if (this.activeModifiers.multiShapeCount > 1) {
      this.spawnMultiShapes(
        this.activeModifiers.multiShapeCount
      );
      return;
    }

    if (this.shouldUseBurstModifierForCurrentChallenge()) {
      this.spawnBurstShapes();
      return;
    }

    if (this.shouldUseTwinModifierForCurrentChallenge()) {
      this.spawnTwinShapes();
      return;
    }

    this.spawnSingleShape();
  }

  spawnSingleShape() {
    this.currentChallengePhase = this.currentPhase;
    const spawn = this.getSingleShapeSpawn(this.currentChallengePhase);

    this.createSingleShapeFromSpawn(spawn);
  }

  createSingleShapeFromSpawn(spawn) {
    const fallingShape = this.createConfiguredShapeFromSpawn(
      spawn,
      this.currentChallengePhase
    );
    const previousActiveShapeRuleName = this.activeShapeRuleName;

    this.challengeManager.setSingleShape(fallingShape, fallingShape.challengePhase);
    this.updateVisibleRuleForActiveShape(
      fallingShape.challengePhase.ruleName,
      previousActiveShapeRuleName
    );
  }

  createConfiguredShapeFromSpawn(spawn, challengePhase) {
    const challengePhaseSnapshot = this.createPhaseSnapshot(challengePhase);
    const validationPhaseSnapshot = this.createPhaseSnapshot(
      this.getPhaseWithCurrentWallColors(challengePhase)
    );
    const fallingShape = this.createShapeFromSpawn(spawn);

    fallingShape.spawnEntryMode = spawn.entryMode || "bottom";
    fallingShape.spawnPhysicalSide = spawn.physicalSide || null;

    this.applyVoidModifierToShape(fallingShape, challengePhaseSnapshot);
    this.applyRevealModifierToShape(fallingShape, challengePhaseSnapshot);
    fallingShape.challengePhase = challengePhaseSnapshot;
    fallingShape.validationPhase = validationPhaseSnapshot;
    const gravityValues =
      ChallengePhysics.getGravityValues(
        challengePhaseSnapshot,
        fallingShape.spawnEntryMode,
        challengePhaseSnapshot.modifierSnapshot?.fallDifficulty ||
        this.activeModifiers.fallDifficulty
      );

    fallingShape.upwardGravity =
      this.scaler.x(gravityValues.upwardGravity);

    fallingShape.downwardGravity =
      this.scaler.x(gravityValues.downwardGravity);
    if (fallingShape.isRevealShape) fallingShape.downwardGravity *= GAME_CONFIG.revealFallGravityMultiplier;
    fallingShape.advancedSpawnState = "none";
    if (Tutorial.isActive) fallingShape.velocityY *= Tutorial.IMPULSE_MULTIPLIER;

    return fallingShape;
  }

  shouldUseBurstModifierForCurrentChallenge() {
    return Boolean(
      this.activeModifiers.burst &&
      this.activeModifiers.multiShapeCount === 1
    );
  }

  shouldUseTwinModifierForCurrentChallenge() {
    return Boolean(
      this.activeModifiers.twin &&
      !this.activeModifiers.burst &&
      this.activeModifiers.multiShapeCount === 1 &&
      !this.activeModifiers.randomSpawn &&
      this.activeModifiers.spawn === "bottom"
    );
  }

  shouldApplyRevealModifierToShape(challengePhase, fallingShape) {
    const challengeModifiers = this.getChallengeModifiers(challengePhase);

    return Boolean(
      challengeModifiers.reveal &&
      fallingShape.spawnEntryMode === "bottom" &&
      fallingShape.velocityY < GAME_CONFIG.revealApexVelocityThreshold
    );
  }

  spawnBurstShapes() {
    this.currentChallengePhase = this.currentPhase;
    const previousActiveShapeRuleName = this.activeShapeRuleName;
    const firstShape = this.createConfiguredShapeFromSpawn(
      this.getSingleShapeSpawn(this.currentChallengePhase),
      this.currentChallengePhase
    );
    firstShape.isBurstShape = true;

    // Nombre de formes de la rafale : réglable par niveau (burstCount), 3 par défaut.
    const burstShapeCount = clamp(
      Math.round(this.activeModifiers.burstCount || GAME_CONFIG.burstShapeCount),
      2,
      3
    );

    this.challengeManager.startBurstChallenge(
      firstShape,
      firstShape.challengePhase,
      burstShapeCount
    );
    this.updateVisibleRuleForActiveShape(
      firstShape.challengePhase.ruleName,
      previousActiveShapeRuleName
    );

    this.scheduleBurstShapeSpawn(1, GAME_CONFIG.burstSecondShapeDelayMs);
    if (burstShapeCount >= 3) {
      this.scheduleBurstShapeSpawn(2, GAME_CONFIG.burstThirdShapeDelayMs);
    }
  }

  spawnTwinShapes() {
    this.currentChallengePhase = this.currentPhase;
    const previousActiveShapeRuleName = this.activeShapeRuleName;
    const leftShape = this.createConfiguredShapeFromSpawn(
      this.getTwinShapeSpawn("left"),
      this.currentChallengePhase
    );
    const rightShape = this.createConfiguredShapeFromSpawn(
      this.getTwinShapeSpawn("right"),
      this.currentChallengePhase
    );

    if (leftShape.x > rightShape.x) {
      [leftShape.x, rightShape.x] = [rightShape.x, leftShape.x];
      [leftShape.velocityX, rightShape.velocityX] = [rightShape.velocityX, leftShape.velocityX];
    }

    // Deux formes à jouer : même hauteur de saut, mais au ralenti.
    [leftShape, rightShape].forEach((shape) => {
      shape.isTwinShape = true;
      shape.velocityY *= Math.sqrt(GAME_CONFIG.twinGravityMultiplier);
      shape.upwardGravity *= GAME_CONFIG.twinGravityMultiplier;
      shape.downwardGravity *= GAME_CONFIG.twinGravityMultiplier;
    });
    rightShape.state = "inactive";

    this.challengeManager.startTwinChallenge(
      leftShape,
      rightShape,
      leftShape.challengePhase
    );
    this.updateVisibleRuleForActiveShape(
      leftShape.challengePhase.ruleName,
      previousActiveShapeRuleName
    );
  }

  getTwinShapeSpawn(side) {
    const spawn = this.getSingleShapeSpawn(this.currentChallengePhase);

    if (this.spawnController.shouldSpawnThroughMovingGaps()) {
      if (side === "left") this.usedMultiShapeSpawnXs = [];
      const preferredX = this.scaler.x(GAME_CONFIG.designWidth * (side === "left" ? 0.25 : 0.75));
      const spawnX = this.getSafeMultiShapeSlideSpawnX(preferredX);
      this.usedMultiShapeSpawnXs.push(spawnX);

      return {
        ...spawn,
        x: spawnX,
        velocityX: this.spawnController.getMovingBottomSpawnVelocityX(spawnX)
      };
    }

    const centerX = this.scaler.x(GAME_CONFIG.designWidth / 2);
    const horizontalOffset = this.scaler.x(GAME_CONFIG.twinHorizontalOffset);

    return {
      ...spawn,
      x: side === "left"
        ? centerX - horizontalOffset
        : centerX + horizontalOffset
    };
  }

  scheduleBurstShapeSpawn(burstShapeIndex, delayMs) {
    const burstChallengePhase = this.currentChallengePhase;
    const timeoutId = GameClock.setTimeout(() => {
      this.challengeManager.removeBurstShapeTimeout(timeoutId);

      if (this.state !== "playing") return;
      if (!this.challengeManager.isBurstChallengeActive()) return;
      if (this.currentChallengePhase !== burstChallengePhase) return;

      const fallingShape = this.createConfiguredShapeFromSpawn(
        this.getSingleShapeSpawn(burstChallengePhase),
        burstChallengePhase
      );
      fallingShape.isBurstShape = true;
      fallingShape.state = "inactive";
      this.challengeManager.appendBurstShape(fallingShape, burstShapeIndex);
    }, delayMs);

    this.challengeManager.setBurstShapeTimeout(timeoutId);
  }

  applyVoidModifierToShape(fallingShape, challengePhase) {
    const challengeModifiers = this.getChallengeModifiers(challengePhase);

    fallingShape.isVoid = false;

    if (!challengeModifiers.void) return;
    if (Rng.next("shapes") >= GAME_CONFIG.voidSpawnChance) return;

    fallingShape.isVoid = true;

    if (challengePhase.ruleName === "SHAPE") {
      fallingShape.shapeName = getRandomItem(VOID_SHAPES);
      fallingShape.colorId = getRandomItem(AVAILABLE_COLOR_IDS);
      return;
    }

    fallingShape.shapeName = getRandomItem(AVAILABLE_SHAPES);
    fallingShape.colorId = getRandomItem(VOID_COLOR_IDS);
  }

  applyRevealModifierToShape(fallingShape, challengePhase) {
    if (!this.shouldApplyRevealModifierToShape(challengePhase, fallingShape)) return;

    fallingShape.enableReveal(GameClock.now());
  }

  getChallengeModifiers(challengePhase) {
    return challengePhase?.modifierSnapshot || this.activeModifiers;
  }

  updateVisibleRuleForActiveShape(nextRuleName, previousRuleName = this.activeShapeRuleName) {
    this.activeShapeRuleName = nextRuleName;

    if (previousRuleName && previousRuleName !== nextRuleName) {
      this.showRuleTransitionFeedback(nextRuleName);
    }
  }

  getSingleShapeSpawn(phase) {
    return this.spawnController.getSingleShapeSpawn(phase);
  }

  getCurrentSpawnMode() {
    if (this.activeModifiers.randomSpawn) {
      return getRandomItem(SPAWN_MODES);
    }

    return SPAWN_MODES.includes(this.activeModifiers.spawn)
      ? this.activeModifiers.spawn
      : "bottom";
  }

  createPhaseSnapshot(phase) {
    if (!phase) return null;

    return {
      ...phase,
      modifierSnapshot: phase.modifierSnapshot
        ? { ...phase.modifierSnapshot }
        : undefined,
      receiverColorsByPositionId: { ...phase.receiverColorsByPositionId },
      receiverShapesByPositionId: { ...phase.receiverShapesByPositionId }
    };
  }


  createShapeFromSpawn(spawn, state = "active") {
    return new FallingShape({
      x: spawn.x,
      y: spawn.y,
      radius: this.scaler.x(GAME_CONFIG.shapeRadius),
      colorId: getRandomItem(AVAILABLE_COLOR_IDS),
      shapeName: getRandomItem(AVAILABLE_SHAPES),
      velocityX: spawn.velocityX,
      velocityY: spawn.velocityY,
      state
    });
  }

  spawnMultiShapes(shapeCount) {
    this.clearPendingMultiShapeSpawn();
    const clampedShapeCount = clamp(Math.round(shapeCount), 2, 4);
    this.currentChallengePhase = this.createPhaseSnapshot(this.currentPhase);
    this.currentChallengePhase.multiShapeCount = clampedShapeCount;
    this.currentChallengePhase.modifierSnapshot = { ...this.activeModifiers };

    const previousActiveShapeRuleName = this.activeShapeRuleName;
    this.usedMultiShapeSpawnXs = [];
    const spawnXPositions = this.createMultiShapeSpawnXPositions(clampedShapeCount);

    spawnXPositions.forEach((spawnX, shapeIndex) => {
      const spawnDelayMs = shapeIndex * GAME_CONFIG.multiShapeSpawnDelayMs;

      if (spawnDelayMs === 0) {
        const firstShape = this.createMultiShapeFromSpawnX(spawnX, shapeIndex);
        this.challengeManager.startMultiShapeChallenge(
          firstShape,
          firstShape.challengePhase,
          clampedShapeCount
        );
        this.updateVisibleRuleForActiveShape(
          firstShape.challengePhase.ruleName,
          previousActiveShapeRuleName
        );
        return;
      }

      this.scheduleMultiShapeSpawn(shapeIndex, spawnX, spawnDelayMs);
    });
  }

  scheduleMultiShapeSpawn(shapeIndex, preferredSpawnX, delayMs) {
    const multiShapeChallengePhase = this.currentChallengePhase;
    const timeoutId = GameClock.setTimeout(() => {
      this.challengeManager.removeMultiShapeTimeout(timeoutId);

      if (this.state !== "playing") return;
      if (!this.challengeManager.isMultiShapeChallengeActive()) return;
      if (this.currentChallengePhase !== multiShapeChallengePhase) return;

      const fallingShape = this.createMultiShapeFromSpawnX(
        preferredSpawnX,
        shapeIndex
      );
      this.challengeManager.appendMultiShape(fallingShape, shapeIndex);
    }, delayMs);

    this.challengeManager.setMultiShapeTimeout(timeoutId);
  }

  createMultiShapeFromSpawnX(preferredSpawnX, shapeIndex) {
    const spawn = this.createMultiShapeSpawn(preferredSpawnX);
    const fallingShape = this.createConfiguredShapeFromSpawn(
      spawn,
      this.currentChallengePhase
    );

    fallingShape.isMultiShape = true;
    fallingShape.multiShapeIndex = shapeIndex;
    fallingShape.upwardGravity *=
      GAME_CONFIG.multiShapeGravityMultiplier;

    fallingShape.downwardGravity *=
      GAME_CONFIG.multiShapeGravityMultiplier;
    return fallingShape;
  }

  createMultiShapeSpawn(preferredSpawnX) {
    const spawnX = this.activeModifiers.slide
      ? this.getSafeMultiShapeSlideSpawnX(preferredSpawnX)
      : preferredSpawnX;
    this.usedMultiShapeSpawnXs?.push(spawnX);

    return {
      x: spawnX,
      y: this.scaler.y(this.scaler.designHeight + 38),
      velocityX: this.getMultiShapeHorizontalVelocity(spawnX),
      velocityY: this.scaler.y(this.currentChallengeSpawnImpulse),
      entryMode: "bottom"
    };
  }

  // Avec slide, chaque forme sort par un trou du bas. On évite le point de sortie
  // des formes déjà sorties : autre trou si possible, sinon l'autre bout du même trou.
  getSafeMultiShapeSlideSpawnX(preferredSpawnX) {
    const modifierVisualState = this.getModifierVisualState(GameClock.now());
    const spawnOptions = this.arena.getMovingBottomGapSpawnOptions(
      this.currentChallengePhase,
      modifierVisualState
    );

    if (!spawnOptions.length) return preferredSpawnX;

    const usedSpawnXs = this.usedMultiShapeSpawnXs || [];
    const wantedSpacing = this.scaler.x(GAME_CONFIG.multiShapeMinHorizontalSpacing);
    const candidates = spawnOptions.flatMap((option) => [
      option.spawnX,
      option.safeLeftX ?? option.spawnX,
      option.safeRightX ?? option.spawnX
    ]);

    const getSpacing = (spawnX) => usedSpawnXs.length
      ? Math.min(...usedSpawnXs.map((usedX) => Math.abs(usedX - spawnX)), wantedSpacing)
      : wantedSpacing;

    const bestGapSpawnX = candidates.reduce((bestSpawnX, spawnX) => {
      const spacingGain = getSpacing(spawnX) - getSpacing(bestSpawnX);
      if (spacingGain > 0.5) return spawnX;
      if (spacingGain < -0.5) return bestSpawnX;

      return Math.abs(spawnX - preferredSpawnX) < Math.abs(bestSpawnX - preferredSpawnX)
        ? spawnX
        : bestSpawnX;
    }, candidates[0]);

    if (getSpacing(bestGapSpawnX) >= wantedSpacing * 0.6) return bestGapSpawnX;

    // Pas assez de trous libres (3 formes) : on sort à l'endroit du bas le plus loin
    // des autres formes. Sans risque : une forme pas encore swipée ne touche pas les rails.
    const margin = this.scaler.x(GAME_CONFIG.shapeRadius + GAME_CONFIG.movingBottomSpawnSafetyMargin);
    const maxX = this.scaler.x(GAME_CONFIG.designWidth) - margin;
    const sampleCount = 24;
    let farthestX = preferredSpawnX;

    for (let index = 0; index <= sampleCount; index += 1) {
      const sampleX = margin + ((maxX - margin) * index) / sampleCount;
      if (getSpacing(sampleX) > getSpacing(farthestX)) farthestX = sampleX;
    }

    return farthestX;
  }

  createMultiShapeSpawnXPositions(shapeCount) {
    const safeMargin = this.scaler.x(
      GAME_CONFIG.shapeRadius +
      GAME_CONFIG.movingBottomSpawnSafetyMargin
    );
    const minX = safeMargin;
    const maxX = this.scaler.x(GAME_CONFIG.designWidth) - safeMargin;
    const spacing = this.scaler.x(GAME_CONFIG.multiShapeMinHorizontalSpacing);
    const availableWidth = Math.max(maxX - minX, spacing * (shapeCount - 1));
    const slotWidth = availableWidth / shapeCount;

    const positions = Array.from({ length: shapeCount }, (_, index) => {
      const slotStart = minX + index * slotWidth;
      const slotEnd = index === shapeCount - 1
        ? maxX
        : Math.min(maxX, slotStart + slotWidth);
      const jitterInset = Math.min(slotWidth * 0.24, spacing * 0.35);
      const randomMin = Math.min(slotEnd, slotStart + jitterInset);
      const randomMax = Math.max(randomMin, slotEnd - jitterInset);
      return randomMin + Rng.next("shapes") * (randomMax - randomMin || 1);
    });

    for (let index = 1; index < positions.length; index += 1) {
      if (positions[index] - positions[index - 1] < spacing) {
        positions[index] = Math.min(maxX, positions[index - 1] + spacing);
      }
    }

    return this.shuffleMultiShapeSpawnOrder(positions);
  }

  shuffleMultiShapeSpawnOrder(positions) {
    const shuffledPositions = [...positions];

    for (let index = shuffledPositions.length - 1; index > 0; index -= 1) {
      const randomIndex = Math.floor(Rng.next("walls") * (index + 1));
      [shuffledPositions[index], shuffledPositions[randomIndex]] = [
        shuffledPositions[randomIndex],
        shuffledPositions[index]
      ];
    }

    return shuffledPositions;
  }

  getMultiShapeHorizontalVelocity(spawnX) {
    const centerX = this.scaler.x(GAME_CONFIG.designWidth / 2);
    const centerZoneHalfWidth = this.scaler.x(
      GAME_CONFIG.movingBottomSpawnCenterZoneWidth / 2
    );
    const impulse = this.scaler.x(GAME_CONFIG.multiShapeHorizontalImpulse);

    if (spawnX < centerX - centerZoneHalfWidth) return impulse;
    if (spawnX > centerX + centerZoneHalfWidth) return -impulse;

    return (Rng.next("shapes") < 0.5 ? -1 : 1) * impulse * 0.35;
  }

  getCollisionPhaseForShape(shape) {
    return shape.challengePhase || this.currentChallengePhase || this.currentPhase;
  }

  getValidationPhaseForShape(shape) {
    const shapeChallengePhase = shape.challengePhase || this.currentChallengePhase || this.currentPhase;

    if (this.phaseUsesLiveReceiverStateForValidation(shapeChallengePhase)) {
      const liveReceiverPhase = this.getPhaseWithCurrentWallColors(shapeChallengePhase);
      return this.createPhaseSnapshot({
        ...liveReceiverPhase,
        ruleName: shapeChallengePhase.ruleName
      });
    }

    return shape.validationPhase || this.getPhaseWithCurrentWallColors(shapeChallengePhase);
  }

  phaseUsesLiveReceiverStateForValidation(phase) {
    return Boolean(
      this.usesReceiverRotation() ||
      this.usesReceiverPermutation()
    );
  }

  resolveIgnoredVoidShape(resolvedShape) {
    resolvedShape.state = "resolved";

    if (this.challengeManager.isActiveBurstShape(resolvedShape)) {
      this.advanceBurstSequenceAfterResolvedActiveShape(
        resolvedShape,
        false
      );
      return;
    }

    if (this.challengeManager.isActiveTwinShape(resolvedShape)) {
      this.advanceTwinSequenceAfterResolvedActiveShape(
        resolvedShape,
        false
      );
      return;
    }

    if (this.challengeManager.isTwinShape(resolvedShape)) {
      return;
    }

    if (this.challengeManager.isMultiShapeShape(resolvedShape)) {
      this.finishMultiShapeIfResolved(
        false,
        resolvedShape.challengePhase || this.currentChallengePhase || this.currentPhase
      );
      return;
    }

    if (this.tryStartPendingModifierIntro()) return;

    this.scheduleNextChallengeAfterResolution(
      resolvedShape.challengePhase ||
      this.currentChallengePhase ||
      this.currentPhase
    );
  }

  resolveReceiverTouch(resolvedShape, touchedReceiver) {
    if (resolvedShape.isVoid) {
      this.endGame(this.buildDeathReveal(resolvedShape, touchedReceiver));
      return;
    }

    const challengePhase = resolvedShape.challengePhase || this.currentChallengePhase || this.currentPhase;
    const validationPhase = this.getValidationPhaseForShape(resolvedShape);
    const expectedReceiver = this.rules.getExpectedReceiver(resolvedShape, validationPhase);
    const isCorrectReceiver = touchedReceiver.id === expectedReceiver.id;

    this.particleSystem.createBurst(
      resolvedShape.x,
      resolvedShape.y,
      this.arena.getReceiverNeonColor(touchedReceiver, validationPhase),
      isCorrectReceiver
    );

    if (isCorrectReceiver) {
      const hitColor = this.arena.getReceiverNeonColor(touchedReceiver, validationPhase);
      const perfectStreak = Meta.registerHit(resolvedShape.reactionMs);
      SoundManager.playSuccess(perfectStreak);
      Haptics.play(perfectStreak > 0 ? 12 : 6);
      this.feedback.hit(resolvedShape, hitColor, perfectStreak);
      if (perfectStreak === 0 && resolvedShape.isClutch) {
        this.feedback.popup("CLUTCH", hitColor);
        Meta.earn(1);
      }
      if (Meta.claimShield()) {
        this.feedback.announce("SHIELD", "It forgives your next mistake");
        SoundManager.playShield();
      }
      Ui.backdrop.ripple(hitColor, perfectStreak > 0 ? 1 : 0.6);
      this.particleSystem.createImpactRing(
        resolvedShape.x,
        resolvedShape.y,
        this.arena.getReceiverNeonColor(
          touchedReceiver,
          validationPhase
        )
      );
    }

    if (!isCorrectReceiver) {
      this.endGame(this.buildDeathReveal(resolvedShape, touchedReceiver));
      return;
    }

    this.receiverEffects.startHitFeedback(
      touchedReceiver.id,
      GameClock.now()
    );

    resolvedShape.state = "resolved";
    this.score += 1;
    this.lastScoreAt = GameClock.now();
    this.handleScoreChange();
    if (this.state === "ended") return;

    if (this.activeModifiers.scatter) {
      this.scatterController.randomize(this.arena);
    }

    if (this.challengeManager.isBurstShape(resolvedShape)) {
      this.finishBurstShapeIfResolved(challengePhase);
      return;
    }

    if (this.challengeManager.isTwinShape(resolvedShape)) {
      this.finishTwinShapeIfResolved(challengePhase);
      return;
    }


    const didRuleChange = false;

    if (this.challengeManager.isMultiShapeShape(resolvedShape)) {
      this.finishMultiShapeIfResolved(
        didRuleChange,
        challengePhase
      );
      return;
    }

    const didAlreadyAdvanceSpawn = [
      "scheduled",
      "spawned"
    ].includes(resolvedShape.advancedSpawnState);
    this.continueAfterResolvedChallenge(didRuleChange, challengePhase, {
      skipSpawn: didAlreadyAdvanceSpawn
    });
  }

  // Nouvelle étape, record battu, fin du tutoriel.
  handleScoreChange() {
    Tutorial.update(this.score);

    const { run } = Meta;
    if (run.mode === "daily" && this.score >= DAILY_LENGTH) {
      this.endGame(null, { isVictory: true });
      return;
    }

    if (run.mode === "classic" && !run.hasBeatenBest && run.previousBest > 0 && this.score > run.previousBest) {
      run.hasBeatenBest = true;
      this.feedback.popup("NEW BEST", "#ffffff");
      SoundManager.playReward();
      Platform.celebrate();
    }

    const stage = Progression.getStage(this.score);
    if (stage.index === this.stageIndex) return;
    this.stageIndex = stage.index;
    this.updateMusic();
    this.feedback.announce(stage.name, stage.hint);
    SoundManager.playStage();
  }

  finishBurstShapeIfResolved(resolvedChallengePhase) {
    const didCompleteBurst = this.isBurstChallengeFullyResolved();

    if (didCompleteBurst) {
      const didRuleChange = false;
      const didAlreadyAdvanceSpawn = this.challengeManager.hasPendingNextSingleShape();
      this.continueAfterResolvedChallenge(didRuleChange, resolvedChallengePhase, {
        skipSpawn: didAlreadyAdvanceSpawn
      });
      return;
    }

    if (this.usesRepeatedPermutation()) {
      this.startReceiverPermutation(resolvedChallengePhase);
    }
  }

  finishTwinShapeIfResolved(resolvedChallengePhase) {
    const didCompleteTwin = this.isTwinChallengeFullyResolved();

    if (didCompleteTwin) {
      const didRuleChange = false;
      const didAlreadyAdvanceSpawn = this.challengeManager.hasPendingNextSingleShape();
      this.continueAfterResolvedChallenge(didRuleChange, resolvedChallengePhase, {
        skipSpawn: didAlreadyAdvanceSpawn
      });
      return;
    }

    if (this.usesRepeatedPermutation()) {
      this.startReceiverPermutation(resolvedChallengePhase);
    }
  }

  isBurstChallengeFullyResolved() {
    const hasAllBurstShapes =
      this.challengeManager.burstShapes.filter(Boolean).length ===
      this.challengeManager.burstShapeCount;

    const areAllBurstShapesResolved =
      hasAllBurstShapes &&
      this.challengeManager.burstShapes.every(
        (shape) => shape?.state === "resolved"
      );

    if (!areAllBurstShapesResolved) return false;

    return true;
  }

  isTwinChallengeFullyResolved() {
    const hasAllTwinShapes =
      this.challengeManager.twinShapes.filter(Boolean).length ===
      this.challengeManager.twinShapeCount;

    const areAllTwinShapesResolved =
      hasAllTwinShapes &&
      this.challengeManager.twinShapes.every(
        (shape) => shape?.state === "resolved"
      );

    if (!areAllTwinShapesResolved) return false;

    return true;
  }

  advanceBurstSequenceAfterResolvedActiveShape(resolvedShape, shouldScheduleNextChallenge) {
    const didCompleteBurst = this.challengeManager.advanceBurstAfterActiveShape(resolvedShape);

    if (!didCompleteBurst || !shouldScheduleNextChallenge) return;
  }

  advanceTwinSequenceAfterResolvedActiveShape(resolvedShape, shouldScheduleNextChallenge) {
    const didCompleteTwin = this.challengeManager.advanceTwinAfterActiveShape(resolvedShape);

    if (!didCompleteTwin || !shouldScheduleNextChallenge) return;
  }

  updateMultiShapes(deltaSeconds) {
    if (this.currentShapes.length === 0) return;

    this.currentShapes.forEach((shape) => {
      if (shape.state !== "resolved") {
        shape.update(
          deltaSeconds,
          shape.upwardGravity,
          shape.downwardGravity
        );
      }
    });

    for (const shape of this.currentShapes) {
      if (shape.state === "resolved") continue;

      const touchedReceiver = this.arena.findReceiverHitByShape(
        shape,
        this.getCollisionPhaseForShape(shape),
        this.getModifierVisualState(GameClock.now())
      );
      if (touchedReceiver) {
        this.resolveReceiverTouch(shape, touchedReceiver);
        return;
      }

      if (shape.isBelowScreen(this.scaler.canvasHeight, this.scaler.y(28))) {
        if (shape.isVoid && !shape.hasBeenThrown) {
          this.resolveIgnoredVoidShape(shape);
          return;
        }

        this.endGame(this.buildDeathReveal(shape));
        return;
      }
    }
  }

  finishMultiShapeIfResolved(
    shouldStartRuleTransition,
    resolvedChallengePhase
  ) {
    const areAllShapesResolved =
      this.challengeManager.areAllMultiShapesResolved();

    if (areAllShapesResolved) {
      this.continueAfterResolvedChallenge(
        shouldStartRuleTransition,
        resolvedChallengePhase
      );
      return;
    }

    if (this.usesRepeatedPermutation()) {
      this.startReceiverPermutation(
        resolvedChallengePhase
      );
    }
  }

  advanceRuleSequenceForNextLogicalChallenge(previousChallengePhase) {
    this.dynamicRuleSequence.consumeSuccessfulAnswer(
      previousChallengePhase,
      this.currentPhase,
      this.currentRuleSequenceMode
    );
  }

  continueAfterResolvedChallenge(shouldStartRuleTransition, resolvedChallengePhase = this.currentChallengePhase || this.currentPhase, options = {}) {

    const isEasyRhythm =
      this.getCurrentRhythmConfig().trigger === "afterResolution";

    if (isEasyRhythm) {
      const previousRuleName =
        resolvedChallengePhase.ruleName;

      this.advanceRuleSequenceForNextLogicalChallenge(
        resolvedChallengePhase
      );

      const nextRuleName = this.currentRuleName;

      if (previousRuleName !== nextRuleName) {
        this.activeShapeRuleName = nextRuleName;
        this.showRuleTransitionFeedback(nextRuleName);
      }
    }

    if (this.tryStartPendingModifierIntro()) return;

    if (!this.currentPhaseUsesReceiverRotation) {
      this.receiverEffects.stopRotations();
    }

    if (shouldStartRuleTransition && !options.skipSpawn) {
      this.showRuleTransitionFeedback(this.currentRuleName);
    }

    const modifierIntroContext =
      this.getModifierIntroContext(resolvedChallengePhase);

    if (modifierIntroContext) {
      this.deferredNextChallengeBoundaryPhase = resolvedChallengePhase;
      this.startModifierIntroWhenReady(modifierIntroContext);
      return;
    }

    if (this.shouldStartOncePermutation(resolvedChallengePhase)) {
      this.startReceiverPermutation(this.currentPhase);
      return;
    }

    if (this.usesRepeatedPermutation()) {
      this.startReceiverPermutation(resolvedChallengePhase);
      return;
    }

    if (!options.skipSpawn) {
      this.scheduleNextChallengeAfterResolution(
        resolvedChallengePhase
      );
    }
  }



  scheduleNextChallengeAfterResolution(
    previousChallengePhase =
      this.currentChallengePhase ||
      this.currentPhase,
    options = {}
  ) {
    const isEasyRhythm =
      this.getCurrentRhythmConfig().trigger === "afterResolution";

    this.scheduleNextChallengeWithDelay(
      this.getCurrentRhythmDelayMs(),
      previousChallengePhase,
      {
        ...options,
        shouldAdvanceRuleAtSpawn: !isEasyRhythm
      }
    );
  }

  scheduleNextChallengeWithDelay(
    nextSpawnDelayMs,
    previousChallengePhase,
    options = {}
  ) {
    if (this.challengeManager.hasPendingNextSingleShape()) return;

    const nextSingleShapeTimeoutId = GameClock.setTimeout(() => {
      this.challengeManager.nextSingleShapeTimeoutId = null;

      this.spawnNextChallengeAtBoundary(
        previousChallengePhase,
        options
      );
    }, nextSpawnDelayMs);

    this.challengeManager.setNextSingleShapeTimeout(
      nextSingleShapeTimeoutId
    );
  }

  spawnNextChallengeAtBoundary(
    previousChallengePhase,
    options = {}
  ) {
    if (
      this.state === "ended" ||
      this.state === "waiting"
    ) return;

    if (
      this.isShowingModifierIntro ||
      this.pendingModifierIntro
    ) {
      this.deferredNextChallengeBoundaryPhase =
        previousChallengePhase;
      return;
    }

    if (
      this.state === "receiverPermutation" ||
      this.receiverEffects.isPermutationAnimating
    ) {
      this.deferredNextChallengeBoundaryPhase =
        previousChallengePhase;
      return;
    }

    if (options.shouldAdvanceRuleAtSpawn !== false) {
      this.advanceRuleSequenceForNextLogicalChallenge(
        previousChallengePhase
      );
    }

    this.spawnNextChallenge();
  }

  showRuleTransitionFeedback(nextRuleName) {
    Haptics.play(50);
    SoundManager.playRuleChange();
    this.showCenterMessage(
      nextRuleName,
      GAME_CONFIG.ruleTransitionFeedbackDurationMs
    );
  }

  clearPendingGroupSpawnTimeouts() {
    this.challengeManager.clearMultiShapeTimeouts();
    this.challengeManager.clearBurstShapeTimeouts();
  }

  clearAllPendingSpawnTimeouts() {
    this.clearPendingGroupSpawnTimeouts();
    this.challengeManager.clearNextSingleShapeTimeout();
  }

  clearPendingMultiShapeSpawn() {
    this.challengeManager.clearMultiShapeTimeouts();
  }

  resetRuntimeState() {
    this.modifierIntro.reset();
    this.movingReceiverOffset = 0;
    this.flowToShortSlideTransition = null;
  }

  updateReceiverPermutation(currentTime) {
    const wasBlockingPermutation = this.state === "receiverPermutation";
    const didFinishPermutation = this.receiverEffects.updatePermutation(currentTime);
    if (!didFinishPermutation) return;

    if (wasBlockingPermutation) {
      this.state = "playing";
    }

    if (this.deferredNextChallengeBoundaryPhase) {
      const deferredBoundaryPhase =
        this.deferredNextChallengeBoundaryPhase;

      this.deferredNextChallengeBoundaryPhase = null;

      if (
        this.getCurrentRhythmConfig().trigger === "afterResolution"
      ) {
        this.scheduleNextChallengeAfterResolution(
          deferredBoundaryPhase
        );
        return;
      }

      this.spawnNextChallengeAtBoundary(
        deferredBoundaryPhase
      );

      return;
    }

    if (wasBlockingPermutation) {
      this.scheduleNextChallengeAfterResolution();
    }
  }

  updateReceiverRotations(currentTime) {
    this.receiverEffects.updateRotations(
      currentTime,
      this.currentPhase,
      this.state,
      this.activeModifiers.rotation,
      this.activeModifiers.permutation
    );
  }

  startReceiverPermutation(permutationPhase) {
    const permutationMode = this.activeModifiers.permutation;

    if (this.hasEngagedShapes()) {
      this.receiverEffects.startPermutation(
        GameClock.now(),
        permutationPhase,
        permutationMode
      );
      return;
    }

    this.clearPendingGroupSpawnTimeouts();
    this.deferredNextChallengeBoundaryPhase =
      permutationPhase;

    this.state = "receiverPermutation";
    this.clearCurrentChallenge();

    this.receiverEffects.startPermutation(
      GameClock.now(),
      permutationPhase,
      permutationMode
    );
  }

  updateModifierIntro(currentTime) {
    const didFinishIntro = this.modifierIntro.update(currentTime);
    if (!didFinishIntro) return;

    this.state = "playing";

    if (this.deferredNextChallengeBoundaryPhase) {
      const deferredBoundaryPhase = this.deferredNextChallengeBoundaryPhase;
      this.deferredNextChallengeBoundaryPhase = null;
      this.spawnNextChallengeAtBoundary(
        deferredBoundaryPhase,
        {
          shouldAdvanceRuleAtSpawn:
            this.getCurrentRhythmConfig().trigger !== "afterResolution"
        }
      );
      return;
    }

    this.spawnNextChallenge();
  }

  startModifierIntroWhenReady(modifierIntroContext) {
    this.pendingModifierIntro = modifierIntroContext;

    if (this.hasEngagedShapes()) return;

    this.startModifierIntro();
  }

  tryStartPendingModifierIntro() {
    if (!this.pendingModifierIntro || this.hasEngagedShapes()) return false;

    this.startModifierIntro();
    return true;
  }

  startModifierIntro() {
    const introStartedAt = GameClock.now();
    const modifierIntroContext = this.pendingModifierIntro;
    if (!modifierIntroContext?.intro) return;

    const introPhase = modifierIntroContext.phase || this.currentPhase;
    const intro = modifierIntroContext.intro;

    this.pendingModifierIntro = null;
    this.clearPendingGroupSpawnTimeouts();
    this.receiverEffects.stopRotations();
    this.receiverEffects.syncRotationsToPhase(
      introPhase,
      modifierIntroContext.modifiers?.permutation || this.activeModifiers.permutation
    );
    this.clearCurrentChallenge();
    this.state = this.modifierIntro.start(
      introStartedAt,
      intro,
      introPhase.ruleName
    );
  }

  updateMovingReceiverTracks(deltaSeconds) {
    const perimeterLength =
      this.arena.getOuterTrackPerimeterLength();

    const quarterLength =
      perimeterLength /
      this.arena.receivers.length;

    // FLOW -> SHORT SLIDE
    //
    // Le nouveau niveau demande Short + Slide,
    // mais on laisse d'abord le Flow précédent atteindre
    // exactement sa taille minimale.
    if (
      !this.flowToShortSlideTransition &&
      !this.activeModifiers.flow &&
      this.activeModifiers.shortReceivers &&
      this.activeModifiers.slide &&
      this.flowController.startedAt !== null
    ) {
      const currentFlowState =
        this.flowController.getVisualState(
          GameClock.now(),
          true,
          this.flowController.direction
        );

      const targetCycleIndex =
        currentFlowState.progress < 0.5
          ? currentFlowState.cycleIndex
          : currentFlowState.cycleIndex + 1;

      this.flowToShortSlideTransition = {
        direction: this.flowController.direction,
        targetCycleIndex
      };
    }

    if (this.flowToShortSlideTransition) {
      const transition =
        this.flowToShortSlideTransition;

      const currentFlowState =
        this.flowController.getVisualState(
          GameClock.now(),
          true,
          transition.direction
        );

      const reachedMinimum =
        currentFlowState.cycleIndex >
        transition.targetCycleIndex ||
        (
          currentFlowState.cycleIndex ===
          transition.targetCycleIndex &&
          currentFlowState.progress >= 0.5
        );

      if (!reachedMinimum) {
        return;
      }

      const directionMultiplier =
        transition.direction === "counterClockwise"
          ? -1
          : 1;

      const cycleOffset =
        transition.targetCycleIndex *
        quarterLength *
        directionMultiplier;

      let handoffOffset =
        this.movingReceiverOffset +
        cycleOffset;

      if (directionMultiplier === 1) {
        const shortLength =
          this.scaler.x(
            GAME_CONFIG.shortReceiverTrackLength
          );

        handoffOffset +=
          quarterLength - shortLength;
      }

      this.movingReceiverOffset =
        (
          handoffOffset %
          perimeterLength +
          perimeterLength
        ) %
        perimeterLength;

      this.flowController.reset();

      this.flowToShortSlideTransition = null;

      return;
    }

    // FLOW vient de devenir actif :
    // il reprend le mouvement actuel du Slide.
    if (
      this.activeModifiers.flow &&
      this.flowController.startedAt === null &&
      !this.flowController.isAligning
    ) {
      this.flowController.startAlignment();
    }


    // PHASE D'ALIGNEMENT FLOW
    if (
      this.activeModifiers.flow &&
      this.flowController.isAligning
    ) {
      const previousOffset =
        this.movingReceiverOffset;

      const directionMultiplier =
        this.activeModifiers.flowDirection ===
          "counterClockwise"
          ? -1
          : 1;

      const nextOffset =
        (
          previousOffset +
          GAME_CONFIG.movingReceiverSpeed *
          directionMultiplier *
          deltaSeconds +
          perimeterLength
        ) %
        perimeterLength;


      const previousQuarterIndex =
        Math.floor(
          previousOffset /
          quarterLength
        );

      const nextQuarterIndex =
        Math.floor(
          nextOffset /
          quarterLength
        );


      if (directionMultiplier === 1) {
        // CLOCKWISE
        const wrappedAround =
          nextOffset < previousOffset;

        if (
          nextQuarterIndex !== previousQuarterIndex ||
          wrappedAround
        ) {
          this.movingReceiverOffset =
            wrappedAround
              ? 0
              : (previousQuarterIndex + 1) *
              quarterLength;

          this.flowController.startFlow(
            GameClock.now()
          );

          return;
        }
      } else {
        // COUNTER CLOCKWISE
        const wrappedAround =
          nextOffset > previousOffset;

        if (
          nextQuarterIndex !== previousQuarterIndex ||
          wrappedAround
        ) {
          this.movingReceiverOffset =
            previousQuarterIndex *
            quarterLength;

          this.flowController.startFlow(
            GameClock.now()
          );

          return;
        }
      }


      this.movingReceiverOffset =
        nextOffset;

      return;
    }


    // Une fois Flow démarré,
    // plus de mouvement Slide continu.
    if (this.activeModifiers.flow) {
      return;
    }


    // Mode normal sans Slide.
    if (!this.activeModifiers.slide) {
      this.movingReceiverOffset = 0;
      return;
    }


    // SLIDE classique.
    const directionMultiplier =
      this.activeModifiers.slideDirection ===
        "counterClockwise"
        ? -1
        : 1;

    this.movingReceiverOffset =
      (
        this.movingReceiverOffset +
        GAME_CONFIG.movingReceiverSpeed *
        directionMultiplier *
        deltaSeconds +
        perimeterLength
      ) %
      perimeterLength;
  }

  prepareSwipeFromPoint(startPoint) {
    if (!this.requiresPreciseShapeSelection) {
      return Boolean(this.activeShape?.canReceiveSwipe);
    }

    const selectedShape = this.challengeManager.findSelectableShapeAtPoint(startPoint);
    if (!selectedShape) return false;

    this.challengeManager.selectShapeForSwipe(selectedShape);
    return true;
  }

  throwActiveShapeFromSwipe(swipeGesture) {
    if (this.throwTutorialShape({ x: swipeGesture.deltaX, y: swipeGesture.deltaY })) return;

    const thrownShape = this.throwController.throwFromSwipe(swipeGesture);
    this.handleShapeThrown(thrownShape);
    this.challengeManager.clearSelectedShape();
  }

  throwActiveShapeAtTarget(target, gestureDistance = this.scaler.x(120), gestureDurationMs = 110) {
    if (!this.canReceiveInput() || !this.activeShape?.canReceiveSwipe) return;
    if (this.throwTutorialShape(this.throwController.resolveThrowDirection(target))) return;

    const thrownShape = this.throwController.throwAtTarget(target, gestureDistance, gestureDurationMs);
    this.handleShapeThrown(thrownShape);
  }

  // Tap ou clic loin de la forme : elle part vers ce point.
  throwActiveShapeAtPoint(point) {
    const shape = this.activeShape;
    if (!this.canReceiveInput() || !shape?.canReceiveSwipe) return;

    const direction = { x: point.x - shape.x, y: point.y - shape.y };
    if (Math.hypot(direction.x, direction.y) < this.scaler.x(GAME_CONFIG.tapThrowMinDistance)) return;
    if (this.throwTutorialShape(direction)) return;

    shape.throwToward(direction, this.scaler.x(GAME_CONFIG.maxThrowForce), Boolean(shape.isMultiShape));
    this.handleShapeThrown(shape);
  }

  // Pendant le tutoriel, un bon geste part pile vers le coin et un mauvais est refusé.
  // Renvoie vrai si le geste a été traité ici.
  throwTutorialShape(direction) {
    const shape = this.activeShape;
    if (!Tutorial.isActive || !shape?.canReceiveSwipe || !direction) return false;

    const receiver = this.getExpectedReceiverForShape(shape);
    if (Tutorial.accepts(direction, receiver)) {
      this.handleShapeThrown(this.throwController.throwAtTarget(receiver.id));
    } else {
      this.feedback.kick(direction.x, direction.y, 9);
    }
    this.challengeManager.clearSelectedShape();
    return true;
  }

  getExpectedReceiverForShape(shape) {
    return this.rules.getExpectedReceiver(shape, this.getValidationPhaseForShape(shape));
  }

  handleShapeThrown(thrownShape) {
    if (!thrownShape) return;

    SoundManager.playThrow();
    // Rattrapée au tout dernier moment, alors qu'elle sortait de l'écran.
    if (thrownShape.reactionMs > PERFECT_WINDOW_MS && thrownShape.y > this.scaler.canvasHeight * 0.86) thrownShape.isClutch = true;

    if (thrownShape.isVoid) {
      this.endGame(this.buildDeathReveal(thrownShape));
      return;
    }

    if (this.pendingModifierIntro) return;

    if (this.challengeManager.isMultiShapeShape(thrownShape)) {
      this.challengeManager.clearActiveShapeSelection();
      return;
    }

    if (this.challengeManager.isActiveBurstShape(thrownShape)) {
      this.advanceBurstSequenceAfterResolvedActiveShape(
        thrownShape,
        false
      );
      return;
    }

    if (this.challengeManager.isActiveTwinShape(thrownShape)) {
      this.advanceTwinSequenceAfterResolvedActiveShape(
        thrownShape,
        false
      );
      return;
    }

    if (!this.shouldAdvanceSingleChallengeAfterSwipe()) return;

    this.challengeManager.moveActiveShapeToLaunchedShapes();
    this.scheduleNextSingleShapeAfterThrow(
      thrownShape,
      this.getCurrentRhythmDelayMs()
    );
  }

  shouldAdvanceChallengeAfterSwipe() {
    return this.getCurrentRhythmConfig().trigger === "afterSwipe";
  }

  shouldAdvanceSingleChallengeAfterSwipe() {
    return this.shouldAdvanceChallengeAfterSwipe();
  }

  getCurrentRhythmConfig() {
    return getRhythmConfig(this.activeModifiers.rhythmDifficulty);
  }

  getCurrentRhythmDelayMs() {
    return getRhythmDelayMs(
      this.score,
      this.activeModifiers.rhythmDifficulty
    );
  }

  scheduleNextSingleShapeAfterThrow(thrownShape, nextSpawnDelayMs) {
    if (thrownShape.advancedSpawnState !== "none") return;

    thrownShape.advancedSpawnState = "scheduled";
    const nextSingleShapeTimeoutId = GameClock.setTimeout(() => {
      this.challengeManager.nextSingleShapeTimeoutId = null;
      thrownShape.advancedSpawnState = "spawned";
      this.spawnNextChallengeAtBoundary(thrownShape.challengePhase);
    }, nextSpawnDelayMs);

    this.challengeManager.setNextSingleShapeTimeout(nextSingleShapeTimeoutId);
  }

  resolveThrowDirection(target) {
    return this.throwController.resolveThrowDirection(target);
  }

  calculateSwipeThrowForce(gestureDistance, gestureDurationMs) {
    return this.throwController.calculateSwipeThrowForce(gestureDistance, gestureDurationMs);
  }

  calculateThrowForce(direction, gestureDistance, gestureDurationMs) {
    return this.throwController.calculateThrowForce(direction, gestureDistance, gestureDurationMs);
  }

  canReceiveInput() {
    return this.stateController.canReceiveInput;
  }

  isWaitingToStart() {
    return this.stateController.isWaitingToStart;
  }

  startOrRestartFromKeyboard() {
    if (this.state === "ended" && !this.canRestartFromGameOver()) return;
    if (this.isInRun) return;
    if (this.state === "ended") Ui.retry();
    else this.reset();
  }

  // Photo de la mort : où était la forme, où elle aurait dû aller, où elle est allée.
  buildDeathReveal(shape, wrongReceiver = null) {
    if (!shape) return null;

    const validationPhase = this.getValidationPhaseForShape(shape);
    const expectedReceiver = shape.isVoid
      ? null
      : this.rules.getExpectedReceiver(shape, validationPhase);
    const margin = shape.radius * 1.4;

    return {
      shapeName: shape.shapeName,
      colorId: shape.colorId,
      radius: shape.radius,
      x: clamp(shape.x, margin, this.scaler.canvasWidth - margin),
      y: clamp(shape.y, margin, this.scaler.canvasHeight - margin),
      ruleName: validationPhase?.ruleName || null,
      expectedReceiverId: expectedReceiver?.id || null,
      wrongReceiverId: wrongReceiver?.id || null
    };
  }

  getGameOverHoldDurationMs() {
    if (this.isVictory) return GAME_CONFIG.victoryDurationMs;
    return this.deathReveal
      ? GAME_CONFIG.deathRevealDurationMs
      : GAME_CONFIG.gameOverHoldDurationMs;
  }

  canRestartFromGameOver() {
    return (
      GameClock.now() - this.gameOverStartedAt >=
      this.getGameOverHoldDurationMs() + GAME_CONFIG.gameOverTapGuardMs
    );
  }

  // Centre de l'icône du coin (suit slide/flow) ; repli sur le point visé.
  getDeathRevealPoint(receiver, currentTime) {
    return (
      this.arena.getMovingReceiverIconPoint(
        receiver,
        this.visiblePhase,
        this.getModifierVisualState(currentTime)
      ) || this.arena.getReceiverAimPoint(receiver)
    );
  }

  drawDeathReveal(currentTime) {
    const reveal = this.deathReveal;
    if (!reveal) return;

    const context = this.context;
    const elapsedMs = currentTime - this.gameOverStartedAt;
    // S'efface quand le panneau de fin arrive ; l'arène, elle, reste visible derrière.
    const fade = clamp(1 - (elapsedMs - this.getGameOverHoldDurationMs()) / 220, 0, 1);
    if (fade === 0) return;

    // Clignote vite au début pour attirer l'œil, puis se stabilise.
    const blink = elapsedMs < 600 ? (Math.sin(elapsedMs / 55) > -0.3 ? 1 : 0.35) : 1;

    context.save();
    context.globalAlpha = fade;

    const expectedReceiver = reveal.expectedReceiverId
      ? this.arena.findReceiverById(reveal.expectedReceiverId)
      : null;

    if (expectedReceiver) {
      // Anneau blanc qui pulse sur le bon coin
      const target = this.getDeathRevealPoint(expectedReceiver, currentTime);
      const ringRadius = this.scaler.x(GAME_CONFIG.shapeRadius * 1.5 + 6 * Math.sin(elapsedMs / 120));
      context.save();
      context.globalAlpha = fade * blink;
      context.strokeStyle = "#ffffff";
      context.shadowColor = this.arena.getReceiverNeonColor(expectedReceiver, this.visiblePhase);
      context.shadowBlur = this.scaler.x(30);
      context.lineWidth = this.scaler.x(5);
      context.beginPath();
      context.arc(target.x, target.y, ringRadius, 0, Math.PI * 2);
      context.stroke();
      context.restore();
    }

    const wrongReceiver = reveal.wrongReceiverId
      ? this.arena.findReceiverById(reveal.wrongReceiverId)
      : null;

    if (wrongReceiver) {
      // Croix sur le coin touché par erreur
      const wrong = this.getDeathRevealPoint(wrongReceiver, currentTime);
      const size = this.scaler.x(20);
      context.save();
      context.strokeStyle = "#ffffff";
      context.shadowColor = NEON_COLORS.red;
      context.shadowBlur = this.scaler.x(18);
      context.lineWidth = this.scaler.x(6);
      context.lineCap = "round";
      context.beginPath();
      context.moveTo(wrong.x - size, wrong.y - size);
      context.lineTo(wrong.x + size, wrong.y + size);
      context.moveTo(wrong.x + size, wrong.y - size);
      context.lineTo(wrong.x - size, wrong.y + size);
      context.stroke();
      context.restore();
    }

    // La forme figée, bien visible
    ShapeRenderer.draw(
      context,
      { x: reveal.x, y: reveal.y },
      reveal.shapeName,
      NEON_COLORS[reveal.colorId] || "#ffffff",
      reveal.radius,
      fade,
      1.6
    );

    // Rappel de la règle qui était active
    if (reveal.ruleName) {
      context.save();
      context.globalAlpha = fade;
      context.font = `800 ${this.scaler.x(30)}px Orbitron`;
      context.textAlign = "center";
      context.textBaseline = "middle";
      context.fillStyle = "#ffffff";
      context.shadowColor = "rgba(255, 255, 255, 0.8)";
      context.shadowBlur = this.scaler.x(16);
      context.fillText(reveal.ruleName, this.scaler.canvasWidth / 2, this.scaler.canvasHeight * 0.42);
      context.restore();
    }

    context.restore();
  }

  endGame(deathReveal = null, { isVictory = false } = {}) {
    if (this.state === "ended") return;
    if (deathReveal && Meta.spendShield()) {
      this.breakShield();
      return;
    }

    this.deathReveal = deathReveal;
    this.gameOverStartedAt = GameClock.now();
    this.runSummary = Meta.finishRun(this.score);

    this.isVictory = isVictory;
    if (isVictory) {
      Haptics.play([20, 60, 20, 60, 80]);
      SoundManager.playVictory();
      Platform.celebrate();
      this.launchFireworks();
    } else {
      Haptics.play([30, 40, 60]);
      SoundManager.playGameOver();
      this.feedback.rattle();
    }
    Music.muffle();
    this.feedback.targetHeat = 0;
    this.feedback.banner = null;
    Ui.backdrop.ripple(NEON_COLORS[deathReveal?.colorId] || "#ffffff", 1);
    Platform.gameplayStop();

    this.clearAllPendingSpawnTimeouts();
    // Les murs restent comme ils étaient : la révélation doit montrer la vraie arène.
    this.receiverEffects.stopRotations();

    this.state = "ended";
    this.activeShapeRuleName = null;
    this.pendingModifierIntro = null;
    this.deferredNextChallengeBoundaryPhase = null;
    this.clearCurrentChallenge();
  }

  // Le bouclier casse à la place du joueur : même score, une nouvelle forme arrive.
  breakShield() {
    this.clearAllPendingSpawnTimeouts();
    this.clearCurrentChallenge();
    this.pendingModifierIntro = null;
    this.state = "playing";
    this.feedback.rattle();
    this.feedback.targetHeat = 0;
    this.feedback.shatterShield();
    this.feedback.popup("SAVED", "#ffffff");
    Haptics.play([20, 30, 20]);
    SoundManager.playShieldBreak();
    this.scheduleNextChallengeWithDelay(750, this.currentPhase, { shouldAdvanceRuleAtSpawn: false });
  }

  // Ligne d'arrivée du Daily : des gerbes aux 4 couleurs.
  launchFireworks() {
    const { canvasWidth, canvasHeight } = this.scaler;
    [...AVAILABLE_COLOR_IDS, ...AVAILABLE_COLOR_IDS, ...AVAILABLE_COLOR_IDS].forEach((colorId, index) => {
      setTimeout(() => {
        if (this.state !== "ended") return;
        const x = canvasWidth * (0.2 + Math.random() * 0.6);
        const y = canvasHeight * (0.2 + Math.random() * 0.5);
        for (let layer = 0; layer < 3; layer += 1) this.particleSystem.createBurst(x, y, NEON_COLORS[colorId], true);
        this.particleSystem.createImpactRing(x, y, NEON_COLORS[colorId]);
        Ui.backdrop.ripple(NEON_COLORS[colorId], 1);
      }, index * 85);
    });
  }

  // CONTINUE : même score, mêmes murs, une nouvelle forme.
  continueRun() {
    if (this.state !== "ended") return;
    Meta.payContinue();
    this.deathReveal = null;
    this.state = "playing";
    this.clearCurrentChallenge();
    this.particleSystem.clear();
    this.showCenterMessage(this.currentRuleName, 1100);
    Music.openFilter();
    Ui.showGame();
    Platform.gameplayStart();
    this.scheduleNextChallengeWithDelay(700, this.currentPhase, { shouldAdvanceRuleAtSpawn: false });
  }

  clearCurrentChallenge() {
    this.challengeManager.clear();
  }

  showCenterMessage(message, durationMs) {
    this.centerMessage = message;
    this.centerMessageShownAt = GameClock.now();
    this.centerMessageUntil = GameClock.now() + durationMs;
  }

  draw(currentTime) {
    const { context, feedback, scaler } = this;
    context.clearRect(-scaler.bleed, 0, scaler.canvasWidth + scaler.bleed * 2, scaler.canvasHeight);

    if (this.isWaitingToStart()) {
      this.homeScreen.draw(context, currentTime);
      return;
    }

    const shake = feedback.getShakeOffset(currentTime);
    context.save();
    context.translate(shake.x, shake.y);

    this.drawBackground();
    feedback.drawHeat(context);
    feedback.drawShield(context, this.arena.getOuterTrackBounds(), this.arena.getRoundedTrackRadius(), currentTime);
    this.arena.draw(
      context,
      this.visiblePhase,
      this.wallColorAnimationState,
      this.receiverEffects.getHitFeedbackByReceiverId(currentTime),
      this.introVisualState,
      this.getModifierVisualState(currentTime)
    );

    if (this.state === "ended") {
      this.particleSystem.draw(context);
      this.drawDeathReveal(currentTime);
    } else {
      this.drawHud();
      feedback.drawBanner(context, currentTime);
      this.drawTutorial(currentTime);
      this.drawCenterLabel(currentTime);
      this.drawActiveShape(currentTime);
      this.particleSystem.draw(context);
    }

    feedback.drawPopups(context, currentTime);
    context.restore();
  }

  drawTutorial(currentTime) {
    const shape = this.activeShape;
    if (!Tutorial.isActive || !shape) return;
    const receiver = this.getExpectedReceiverForShape(shape);
    Tutorial.draw(
      this.context, this.scaler, shape,
      this.arena.getReceiverAimPoint(receiver),
      this.visibleRuleName, this.getCenterLabelY(), currentTime
    );
  }

  drawBackground() {
    const centerX = this.scaler.canvasWidth / 2;
    const centerY = this.scaler.y(260);
    const gradient = this.context.createRadialGradient(centerX, centerY, 0, centerX, centerY, this.scaler.x(270));
    gradient.addColorStop(0, "rgba(24, 34, 48, 0.55)");
    gradient.addColorStop(1, "rgba(24, 34, 48, 0)");
    this.context.fillStyle = gradient;
    this.context.fillRect(0, 0, this.scaler.canvasWidth, this.scaler.canvasHeight);
  }

  drawHud() {
    const sinceHit = GameClock.now() - (this.lastScoreAt ?? -Infinity);
    const bump = sinceHit < 160 ? 1 + 0.16 * Math.sin((sinceHit / 160) * Math.PI) : 1;

    this.context.save();
    this.context.translate(this.scaler.canvasWidth / 2, this.scaler.y(38));
    this.context.scale(bump, bump);
    this.context.fillStyle = "#f8fbff";
    this.context.shadowColor = "rgba(255, 255, 255, 0.75)";
    this.context.shadowBlur = this.scaler.x(9);
    this.context.textAlign = "center";
    this.context.textBaseline = "middle";
    this.context.font = `600 ${this.scaler.x(46)}px Orbitron`;
    this.context.fillText(String(this.score), 0, 0);
    if (Progression.mode === "daily") {
      const offset = this.context.measureText(String(this.score)).width / 2 + this.scaler.x(8);
      this.context.shadowBlur = 0;
      this.context.fillStyle = "#a9b6cb";
      this.context.textAlign = "left";
      this.context.font = `600 ${this.scaler.text(20)}px Orbitron`;
      this.context.fillText(`/${DAILY_LENGTH}`, offset, this.scaler.y(6));
    }
    this.context.restore();
  }

  drawSpawnTrail(shape, currentTime, spawnRenderScale) {
    const trailStrength = shape.getSpawnTrailStrength(currentTime);

    if (trailStrength <= 0) return;

    const velocityLength = Math.hypot(
      shape.velocityX,
      shape.velocityY
    );

    if (velocityLength < 1) return;

    const directionX = shape.velocityX / velocityLength;
    const directionY = shape.velocityY / velocityLength;

    for (
      let index = GAME_CONFIG.spawnTrailCopies;
      index >= 1;
      index -= 1
    ) {
      const distance = this.scaler.x(
        GAME_CONFIG.spawnTrailSpacing * index
      );

      const trailX =
        shape.x - directionX * distance;

      const trailY =
        shape.y - directionY * distance;

      const copyProgress =
        index / GAME_CONFIG.spawnTrailCopies;

      const opacity =
        GAME_CONFIG.spawnTrailMaxOpacity *
        trailStrength *
        (1 - copyProgress * 0.65);

      this.context.save();

      this.context.translate(trailX, trailY);

      this.context.scale(
        spawnRenderScale.scaleX,
        spawnRenderScale.scaleY
      );

      const renderIdentity = shape.getRenderIdentity();

      ShapeRenderer.draw(
        this.context,
        { x: 0, y: 0 },
        renderIdentity.shapeName,
        NEON_COLORS[renderIdentity.colorId],
        this.scaler.x(
          shape.state === "active"
            ? GAME_CONFIG.shapeRadius * 1.08
            : GAME_CONFIG.shapeRadius
        ),
        opacity,
        0.8
      );

      this.context.restore();
    }
  }

  drawActiveShape(currentTime) {
    const visibleShapes = this.challengeManager.getVisibleShapes();

    visibleShapes
      .filter((shape) => shape.state !== "resolved")
      .forEach((shape) => {

        if (
          shape.spawnAnimationStartedAt === null &&
          shape.y <= this.scaler.canvasHeight
        ) {
          shape.spawnAnimationStartedAt = currentTime;
        }

        const spawnRenderScale = shape.getSpawnRenderScale(currentTime);
        const spawnGlowMultiplier = shape.getSpawnHaloMultiplier(currentTime);

        const swipeRenderScale = shape.getSwipeRenderScale(currentTime);
        const swipeGlowMultiplier = shape.getSwipeHaloMultiplier(currentTime);

        this.drawSpawnTrail(
          shape,
          currentTime,
          spawnRenderScale
        );

        this.drawSwipeTrail(shape, currentTime);

        this.context.save();
        this.context.translate(shape.x, shape.y);
        const velocityAngle =
          Math.atan2(shape.velocityY, shape.velocityX);

        if (shape.hasBeenThrown) {
          this.context.rotate(velocityAngle);

          this.context.scale(
            swipeRenderScale.scaleAlongMovement,
            swipeRenderScale.scalePerpendicular
          );

          this.context.rotate(-velocityAngle);
        } else {
          this.context.scale(spawnRenderScale.scaleX, spawnRenderScale.scaleY);
        }
        const renderIdentity = shape.getRenderIdentity();
        const revealGlowMultiplier = shape.getRevealGlowMultiplier(currentTime);

        ShapeRenderer.draw(
          this.context,
          { x: 0, y: 0 },
          renderIdentity.shapeName,
          NEON_COLORS[renderIdentity.colorId],
          this.scaler.x(shape.state === "active" ? GAME_CONFIG.shapeRadius * 1.08 : GAME_CONFIG.shapeRadius),
          this.getShapeRenderOpacity(shape),
          (shape.hasBeenThrown
            ? swipeGlowMultiplier
            : spawnGlowMultiplier) * revealGlowMultiplier
        );
        this.context.restore();
      });
  }

  getShapeRenderOpacity(shape) {
    if (shape.state === "inactive" && !shape.hasBeenThrown) {
      if (this.challengeManager.isBurstShape(shape)) {
        return GAME_CONFIG.burstWaitingOpacity;
      }

      if (this.challengeManager.isTwinShape(shape)) {
        return GAME_CONFIG.twinWaitingOpacity;
      }
    }

    return shape.state === "inactive" ? 0.7 : 1;
  }

  drawSwipeTrail(shape, currentTime) {
    const trailStrength =
      shape.getSwipeTrailStrength(currentTime);

    if (trailStrength <= 0) return;

    const velocityLength = Math.hypot(
      shape.velocityX,
      shape.velocityY
    );

    if (velocityLength < 1) return;

    const directionX =
      shape.velocityX / velocityLength;

    const directionY =
      shape.velocityY / velocityLength;

    for (
      let index = GAME_CONFIG.swipeTrailCopies;
      index >= 1;
      index -= 1
    ) {
      const distance = this.scaler.x(
        GAME_CONFIG.swipeTrailSpacing * index
      );

      const opacity =
        GAME_CONFIG.swipeTrailMaxOpacity *
        trailStrength *
        (1 - index / GAME_CONFIG.swipeTrailCopies * 0.55);

      this.context.save();

      this.context.translate(
        shape.x - directionX * distance,
        shape.y - directionY * distance
      );

      ShapeRenderer.draw(
        this.context,
        { x: 0, y: 0 },
        shape.shapeName,
        NEON_COLORS[shape.colorId],
        this.scaler.x(GAME_CONFIG.shapeRadius),
        opacity,
        1.5
      );

      this.context.restore();
    }
  }

  drawCenterLabel(currentTime) {
    if (this.isShowingModifierIntro) {
      this.drawModifierIntroLabel();
      return;
    }

    const isFresh = currentTime < this.centerMessageUntil;
    const label = isFresh ? this.centerMessage : this.visibleRuleName;
    const spacing = this.scaler.x(12);
    // La règle vient de changer : le mot arrive en grand puis se pose.
    const sinceShown = currentTime - this.centerMessageShownAt;
    const pop = isFresh ? 1 + 0.35 * Math.pow(1 - Math.min(sinceShown / 260, 1), 3) : 1;

    this.context.save();
    this.context.translate(this.scaler.canvasWidth / 2, this.getCenterLabelY());
    this.context.scale(pop, pop);
    this.context.textAlign = "center";
    this.context.textBaseline = "middle";
    this.context.font = `600 ${this.scaler.x(44)}px Orbitron`;
    this.context.letterSpacing = `${spacing}px`;
    this.context.fillStyle = isFresh ? "#ffffff" : "#8d9cb4";
    this.context.shadowColor = isFresh ? "rgba(255, 255, 255, 0.9)" : "transparent";
    this.context.shadowBlur = isFresh ? this.scaler.x(24) : 0;
    this.context.fillText(label, spacing / 2, 0);
    this.context.restore();
  }

  drawModifierIntroLabel() {
    const [firstWord, secondWord] = this.modifierIntroLines[0].split(" ");
    const centerY = this.scaler.canvasHeight / 2;

    this.context.save();

    this.context.fillStyle = "#ffffff";
    this.context.shadowColor = "rgba(255, 255, 255, 0.95)";
    this.context.shadowBlur = this.scaler.x(26);

    this.context.textAlign = "center";
    this.context.textBaseline = "middle";

    this.context.font = `600 ${this.scaler.x(44)}px Orbitron`;
    this.context.letterSpacing = `${this.scaler.x(10)}px`;

    this.context.fillText(
      firstWord,
      this.scaler.canvasWidth / 2,
      centerY - this.scaler.y(30)
    );

    this.context.fillText(
      secondWord,
      this.scaler.canvasWidth / 2,
      centerY + this.scaler.y(30)
    );

    this.context.restore();
  }

  getModifierVisualState(currentTime) {
    const isFlowTransitionActive =
      Boolean(
        this.flowToShortSlideTransition
      );

    const shouldRenderFlow =
      this.activeModifiers.flow ||
      isFlowTransitionActive;

    const flowDirection =
      isFlowTransitionActive
        ? this.flowToShortSlideTransition.direction
        : this.activeModifiers.flowDirection;
    return {
      blink: this.blinkController.getVisualState(
        currentTime,
        this.activeModifiers.blink
      ),
      pulse: this.pulseController.getVisualState(
        currentTime,
        this.activeModifiers.pulse
      ),
      wave: this.waveController.getVisualState(
        currentTime,
        this.activeModifiers.wave
      ),
      flow: this.flowController.getVisualState(
        currentTime,
        shouldRenderFlow,
        flowDirection
      ),
      pendulum: this.pendulumController.getVisualState(
        currentTime,
        this.activeModifiers.pendulum
      ),
      scatter: this.scatterController.getVisualState(
        this.activeModifiers.scatter
      ),
      receivers: {
        isSliding: Boolean(
          (
            this.activeModifiers.slide &&
            !isFlowTransitionActive
          ) ||
          this.flowController.isAligning
        ),

        isShort: Boolean(
          this.activeModifiers.shortReceivers &&
          !isFlowTransitionActive
        ),

        movingOffset:
          this.movingReceiverOffset
      }
    };
  }

  getCenterLabelY() {
    const extraHeight = Math.max(this.scaler.designHeight - this.scaler.baseDesignHeight, 0);
    return this.scaler.y(486 + extraHeight * 0.5);
  }

  get visiblePhase() {
    return this.getPhaseWithCurrentWallColors(this.currentChallengePhase || this.currentPhase);
  }

  get visibleRuleName() {
    return this.activeShape?.challengePhase?.ruleName || this.activeShapeRuleName || this.visiblePhase.ruleName;
  }

  get wallColorAnimationState() {
    return this.receiverEffects.animationState;
  }

  getPhaseWithCurrentWallColors(phase) {
    return this.receiverEffects.getPhaseWithCurrentReceiverState(
      phase,
      this.activeModifiers.permutation,
      this.activeModifiers.rotation
    );
  }

  get activeChallengeUsesMultipleShapes() {
    return this.challengeManager.isMultiShapeChallengeActive() || this.activeModifiers.multiShapeCount > 1;
  }

  get requiresPreciseShapeSelection() {
    return this.activeModifiers.shapeSwipe || this.activeChallengeUsesMultipleShapes;
  }

  get currentChallengeSpawnImpulse() {
    const challengePhase =
      this.currentChallengePhase || this.currentPhase;

    return ChallengePhysics.getSpawnImpulse(
      challengePhase,
      challengePhase?.modifierSnapshot?.fallDifficulty ||
      this.activeModifiers.fallDifficulty
    );
  }

  usesReceiverPermutation() {
    return usesAnyPermutation(this.activeModifiers.permutation);
  }

  usesRepeatedPermutation() {
    return (
      this.usesReceiverPermutation() &&
      this.activeModifiers.permutationFrequency === "each"
    );
  }

  shouldStartOncePermutation(resolvedChallengePhase) {
    const previousLevel = resolvedChallengePhase?.level;
    const nextLevel = this.currentLevel;

    if (!previousLevel || previousLevel === nextLevel) {
      return false;
    }

    const previousModifiers =
      getModifiersForLevel(previousLevel);

    const nextModifiers =
      getModifiersForLevel(nextLevel);

    return (
      nextModifiers.permutation !== "none" &&
      nextModifiers.permutationFrequency === "once"
    );
  }

  usesReceiverRotation() {
    return usesAnyRotation(this.activeModifiers.rotation);
  }

  hasEngagedShapes() {
    return (
      this.challengeManager.hasUnresolvedShapes() ||
      this.challengeManager.hasPendingNextSingleShape()
    );
  }

  getModifierIntroContext(resolvedChallengePhase) {
    const previousLevel = resolvedChallengePhase?.level;
    const nextLevel = this.currentLevel;

    if (!previousLevel || previousLevel === nextLevel) return null;

    const previousModifiers = getModifiersForLevel(previousLevel);
    const nextModifiers = getModifiersForLevel(nextLevel);
    const intro = this.modifierIntro.getIntroForModifierTransition(
      previousModifiers,
      nextModifiers
    );

    if (!intro) return null;

    return {
      intro,
      phase: this.createPhaseSnapshot(this.currentPhase),
      modifiers: { ...nextModifiers }
    };
  }

  shouldStartModifierIntro(resolvedChallengePhase) {
    return Boolean(this.getModifierIntroContext(resolvedChallengePhase));
  }

  randomizeScatterForNextChallenge() {
    if (!this.activeModifiers.scatter) return;

    this.scatterController.randomize(this.arena);
  }

  get currentPhaseUsesReceiverRotation() {
    return this.usesReceiverRotation();
  }

  get isShowingModifierIntro() {
    return this.stateController.isShowingModifierIntro;
  }

  get modifierIntroLines() {
    return this.modifierIntro.getLines();
  }

  get activeShape() {
    return this.challengeManager.activeShape;
  }

  set activeShape(nextShape) {
    this.challengeManager.activeShape = nextShape;
  }

  get currentShapes() {
    return this.challengeManager.currentShapes;
  }

  set currentShapes(nextShapes) {
    this.challengeManager.currentShapes = nextShapes;
  }

  get activeShapeIndex() {
    return this.challengeManager.activeShapeIndex;
  }

  set activeShapeIndex(nextShapeIndex) {
    this.challengeManager.activeShapeIndex = nextShapeIndex;
  }

  get currentChallengePhase() {
    return this.challengeManager.currentChallengePhase;
  }

  set currentChallengePhase(nextChallengePhase) {
    this.challengeManager.currentChallengePhase = nextChallengePhase;
  }

  get state() {
    return this.stateController.value;
  }

  set state(nextState) {
    this.stateController.set(nextState);
  }

  get currentRuleName() {
    return this.currentPhase.ruleName;
  }

  get currentPhase() {
    const basePhase = this.rules.getCurrentPhase(this.score);
    const phaseWithRunLayout = {
      ...basePhase,
      receiverColorsByPositionId: { ...this.runReceiverColorsByPositionId },
      receiverShapesByPositionId: { ...this.runReceiverShapesByPositionId }
    };

    return this.dynamicRuleSequence.getPhaseWithCurrentRule(
      phaseWithRunLayout,
      this.currentRuleSequenceMode
    );
  }

  get currentLevel() {
    return this.rules.getLevel(this.score);
  }

  get currentRuleSequenceMode() {
    return getRuleSequenceModeForScore(this.score);
  }

  get activeModifiers() {
    return getModifiersForLevel(this.currentLevel);
  }

  get introVisualState() {
    if (!this.isShowingModifierIntro) {
      return null;
    }

    return {
      railOpacity: 0.18,
      iconOpacity: 0.18
    };
  }

}

function createRandomReceiverLayout(values) {
  const shuffledValues = [...values];

  for (let index = shuffledValues.length - 1; index > 0; index -= 1) {
    const randomIndex = Math.floor(Rng.next("walls") * (index + 1));
    [shuffledValues[index], shuffledValues[randomIndex]] = [
      shuffledValues[randomIndex],
      shuffledValues[index]
    ];
  }

  return RECEIVER_DEFINITIONS.reduce((layoutByReceiverId, receiverDefinition, index) => {
    layoutByReceiverId[receiverDefinition.id] = shuffledValues[index];
    return layoutByReceiverId;
  }, {});
}

function getRandomItem(items) {
  return items[Math.floor(Rng.next("shapes") * items.length)];
}

function getRandomItemExcept(items, excludedItem) {
  const availableItems = items.filter(
    (item) => item !== excludedItem
  );

  // Purement visuel (défilement de MIRAGE) : hors de Rng, sinon la durée changerait la suite.
  return availableItems[Math.floor(Math.random() * availableItems.length)];
}

function clamp(value, minValue, maxValue) {
  return Math.min(maxValue, Math.max(minValue, value));
}

const game = new NeonSwipeGame({
  canvas: canvasElement,
  context: drawingContext
});

// Accès console pour le développement et les tests de tools/.
window.game = game;

if (TEST_START_SCORE) Save.write = () => {};
Themes.apply();
Meta.init();
Ui.init(game);
game.start();
Platform.init();
