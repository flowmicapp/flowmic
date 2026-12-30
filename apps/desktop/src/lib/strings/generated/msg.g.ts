// GENERATED — DO NOT EDIT BY HAND.
// Source: i18n/desktop/*.json + i18n/desktop/leaves.json
// Regenerate: node scripts/i18n/gen-desktop-ts.mjs
//
// THE COUNT-BEARING MESSAGES. They are FUNCTIONS and not word fragments
// because WORD ORDER is a property of the language — ja/ko put the counter
// before the verb where zh/en put it after — so a composed sentence lives in
// exactly one place. The interfaces (the key contract, with the reasoning) are
// hand-written in ../contract.ts; only the arms are generated.
//
// Same English fallback as the string catalogue and for the same reason: an
// untranslated arm is inherited by spread, so it renders an English sentence
// rather than `undefined is not a function`.
//
// `CATALOGUE` is in scope because three arms read a sibling string through it
// (「已复制」 is spelled once and reused as a prefix — anti-façade wiring). The
// LOCALE IN THOSE READS IS DELIBERATE: an arm belongs to its language, so an
// inherited English arm keeps reading the English prefix and the sentence
// stays in one language.

import type { CapsuleMsg, SettingsMsg, TlBatchMsg, TlRetentionMsg, TlMetricsMsg } from '../contract';
import type { UiLocale } from './locales.g';
import { CATALOGUE } from './catalogue.g';

const CAPSULE_MSG_EN: CapsuleMsg = {
  sessionMeta: (clock, segments) => `${clock} · ${segments} ${segments === 1 ? 'part' : 'parts'}`,
};

// zh-CN (中文) — 1/1 translated;
// the rest inherit en by construction (owner 2026-08-14, 17 册 §0-bis).
const CAPSULE_MSG_ZH_CN: CapsuleMsg = {
  ...CAPSULE_MSG_EN,
  sessionMeta: (clock, segments) => `${clock} · ${segments} 段`,
};

// zh-TW (繁體中文) — 1/1 translated;
// the rest inherit en by construction (owner 2026-08-14, 17 册 §0-bis).
const CAPSULE_MSG_ZH_TW: CapsuleMsg = {
  ...CAPSULE_MSG_EN,
  sessionMeta: (clock, segments) => `${clock} · ${segments} 段`,
};

// fr (Français) — 1/1 translated;
// the rest inherit en by construction (owner 2026-08-14, 17 册 §0-bis).
const CAPSULE_MSG_FR: CapsuleMsg = {
  ...CAPSULE_MSG_EN,
  sessionMeta: (clock, segments) => `${clock} · ${segments} ${segments === 1 ? 'partie' : 'parties'}`,
};

// es (Español) — 1/1 translated;
// the rest inherit en by construction (owner 2026-08-14, 17 册 §0-bis).
const CAPSULE_MSG_ES: CapsuleMsg = {
  ...CAPSULE_MSG_EN,
  sessionMeta: (clock, segments) => `${clock} · ${segments} ${segments === 1 ? 'parte' : 'partes'}`,
};

// de (Deutsch) — 1/1 translated;
// the rest inherit en by construction (owner 2026-08-14, 17 册 §0-bis).
const CAPSULE_MSG_DE: CapsuleMsg = {
  ...CAPSULE_MSG_EN,
  sessionMeta: (clock, segments) => `${clock} · ${segments} ${segments === 1 ? 'Teil' : 'Teile'}`,
};

// ja (日本語) — 1/1 translated;
// the rest inherit en by construction (owner 2026-08-14, 17 册 §0-bis).
const CAPSULE_MSG_JA: CapsuleMsg = {
  ...CAPSULE_MSG_EN,
  sessionMeta: (clock, segments) => `${clock} · ${segments} 個`,
};

// ko (한국어) — 1/1 translated;
// the rest inherit en by construction (owner 2026-08-14, 17 册 §0-bis).
const CAPSULE_MSG_KO: CapsuleMsg = {
  ...CAPSULE_MSG_EN,
  sessionMeta: (clock, segments) => `${clock} · ${segments}개`,
};

// ru (Русский) — 1/1 translated;
// the rest inherit en by construction (owner 2026-08-14, 17 册 §0-bis).
const CAPSULE_MSG_RU: CapsuleMsg = {
  ...CAPSULE_MSG_EN,
  sessionMeta: (clock, segments) => `${clock} · ${segments} фрагм.`,
};

export const CAPSULE_MSG_BY_LOCALE: Record<UiLocale, CapsuleMsg> = {
  'en': CAPSULE_MSG_EN,
  'zh-CN': CAPSULE_MSG_ZH_CN,
  'zh-TW': CAPSULE_MSG_ZH_TW,
  'fr': CAPSULE_MSG_FR,
  'es': CAPSULE_MSG_ES,
  'de': CAPSULE_MSG_DE,
  'ja': CAPSULE_MSG_JA,
  'ko': CAPSULE_MSG_KO,
  'ru': CAPSULE_MSG_RU,
};

const SETTINGS_MSG_EN: SettingsMsg = {
  modelDownloadSize: (size) => `Download the model (about ${size}, one time)`,
  modelResume: (pct) => `Resume the download (${pct} done)`,
  modelFiles: (done, total) => `File ${done} of ${total}`,
  modelEtaMinutes: (n) => `about ${n} min left`,
  modelResumedFrom: (size) => `resumed — ${size} was already on disk`,
  modelOfferMissing: (lang, size) => `${lang}: download its offline speech model (${size}) so this computer can transcribe your speech without the cloud.`,
  modelOfferBetter: (lang, size) => `${lang}: we recommend a different offline model (${size}) here. Keep speaking while it downloads, and your current model will stay active until it is ready.`,
  modelOfferBetterReady: (lang) => `${lang}: we recommend a different offline model here, and it is already on this computer so no download is needed.`,
  modelOfferNone: (lang) => `${lang}: none of our offline models handles this language reliably yet. Pick another engine in the table on this page, or switch to the cloud channel so our server transcribes it.`,
  sttModelReady: (model) => `Local model ready: ${model}`,
};

// zh-CN (中文) — 10/10 translated;
// the rest inherit en by construction (owner 2026-08-14, 17 册 §0-bis).
const SETTINGS_MSG_ZH_CN: SettingsMsg = {
  ...SETTINGS_MSG_EN,
  modelDownloadSize: (size) => `下载模型（约 ${size}，一次性）`,
  modelResume: (pct) => `继续下载（已完成 ${pct}）`,
  modelFiles: (done, total) => `第 ${done} / ${total} 个文件`,
  modelEtaMinutes: (n) => `剩余约 ${n} 分钟`,
  modelResumedFrom: (size) => `续传——磁盘上已有 ${size}`,
  modelOfferMissing: (lang, size) => `${lang}：下载这个语言的离线模型（${size}），不用连云端，这台电脑就能把你说的话转成文字。`,
  modelOfferBetter: (lang, size) => `${lang}：建议换用另一个离线模型（${size}）。下载期间照常说话就行，新模型就绪前会一直用现在这个。`,
  modelOfferBetterReady: (lang) => `${lang}：建议换用另一个离线模型，它已经在这台电脑里，不用再下载。`,
  modelOfferNone: (lang) => `${lang}：现有的离线模型对这种语言还不够稳。请在本页表格里给它换个识别引擎，或改走云端通道由服务器转写。`,
  sttModelReady: (model) => `本地模型已就绪：${model}`,
};

// zh-TW (繁體中文) — 10/10 translated;
// the rest inherit en by construction (owner 2026-08-14, 17 册 §0-bis).
const SETTINGS_MSG_ZH_TW: SettingsMsg = {
  ...SETTINGS_MSG_EN,
  modelDownloadSize: (size) => `下載模型（約 ${size}，一次性）`,
  modelResume: (pct) => `繼續下載（已完成 ${pct}）`,
  modelFiles: (done, total) => `第 ${done} / ${total} 個檔案`,
  modelEtaMinutes: (n) => `剩餘約 ${n} 分鐘`,
  modelResumedFrom: (size) => `續傳——磁碟上已有 ${size}`,
  modelOfferMissing: (lang, size) => `${lang}：下載這個語言的離線模型（${size}），不必連上雲端，這台電腦就能把你說的話轉成文字。`,
  modelOfferBetter: (lang, size) => `${lang}：建議改用另一個離線模型（${size}）。下載期間照常說話就行，新模型就緒前會繼續用現在這個。`,
  modelOfferBetterReady: (lang) => `${lang}：建議改用另一個離線模型，它已經在這台電腦裡，不必再下載。`,
  modelOfferNone: (lang) => `${lang}：目前的離線模型辨識這個語言還不夠穩。請在本頁表格中幫它換一個辨識引擎，或改走雲端通道由伺服器轉寫。`,
  sttModelReady: (model) => `本機模型已就緒：${model}`,
};

// fr (Français) — 10/10 translated;
// the rest inherit en by construction (owner 2026-08-14, 17 册 §0-bis).
const SETTINGS_MSG_FR: SettingsMsg = {
  ...SETTINGS_MSG_EN,
  modelDownloadSize: (size) => `Télécharger le modèle (environ ${size}, une seule fois)`,
  modelResume: (pct) => `Reprendre le téléchargement (${pct} fait)`,
  modelFiles: (done, total) => `Fichier ${done} sur ${total}`,
  modelEtaMinutes: (n) => `environ ${n} min restantes`,
  modelResumedFrom: (size) => `reprise — ${size} déjà sur le disque`,
  modelOfferMissing: (lang, size) => `${lang} : téléchargez le modèle hors ligne (${size}) pour transcrire votre voix sur cet ordinateur sans passer par le cloud.`,
  modelOfferBetter: (lang, size) => `${lang} : nous conseillons un autre modèle (${size}) pour cette langue. Parlez normalement pendant le téléchargement, le modèle actuel reste actif d'ici là.`,
  modelOfferBetterReady: (lang) => `${lang} : nous conseillons un autre modèle pour cette langue. Il est déjà sur cet ordinateur, aucun téléchargement requis.`,
  modelOfferNone: (lang) => `${lang} : aucun de nos modèles hors ligne ne reconnaît encore cette langue de façon assez fiable. Choisissez un autre moteur dans le tableau de cette page ou passez par le canal cloud pour une transcription sur serveur.`,
  sttModelReady: (model) => `Modèle local prêt : ${model}`,
};

// es (Español) — 10/10 translated;
// the rest inherit en by construction (owner 2026-08-14, 17 册 §0-bis).
const SETTINGS_MSG_ES: SettingsMsg = {
  ...SETTINGS_MSG_EN,
  modelDownloadSize: (size) => `Descargar el modelo (unos ${size}, una sola vez)`,
  modelResume: (pct) => `Reanudar la descarga (${pct} hecho)`,
  modelFiles: (done, total) => `Archivo ${done} de ${total}`,
  modelEtaMinutes: (n) => `quedan unos ${n} min`,
  modelResumedFrom: (size) => `reanudado: ya había ${size} en el disco`,
  modelOfferMissing: (lang, size) => `${lang}: descarga su modelo sin conexión (${size}) para que este ordenador pase tu voz a texto sin usar la nube.`,
  modelOfferBetter: (lang, size) => `${lang}: recomendamos otro modelo (${size}) para este idioma. Sigue hablando mientras se descarga; el actual seguirá activo hasta que esté listo.`,
  modelOfferBetterReady: (lang) => `${lang}: recomendamos otro modelo para este idioma y ya lo tienes en este ordenador, sin necesidad de descargarlo.`,
  modelOfferNone: (lang) => `${lang}: ninguno de nuestros modelos sin conexión reconoce aún este idioma con suficiente fiabilidad. Elige otro motor en la tabla de esta página o usa el canal en la nube para que transcriba el servidor.`,
  sttModelReady: (model) => `Modelo local listo: ${model}`,
};

// de (Deutsch) — 10/10 translated;
// the rest inherit en by construction (owner 2026-08-14, 17 册 §0-bis).
const SETTINGS_MSG_DE: SettingsMsg = {
  ...SETTINGS_MSG_EN,
  modelDownloadSize: (size) => `Modell herunterladen (etwa ${size}, einmalig)`,
  modelResume: (pct) => `Download fortsetzen (${pct} erledigt)`,
  modelFiles: (done, total) => `Datei ${done} von ${total}`,
  modelEtaMinutes: (n) => `noch etwa ${n} Min.`,
  modelResumedFrom: (size) => `fortgesetzt – ${size} lagen bereits auf der Festplatte`,
  modelOfferMissing: (lang, size) => `${lang}: Lade das Offline-Modell (${size}) herunter, damit dein Computer Sprache ohne Cloud in Text umwandelt.`,
  modelOfferBetter: (lang, size) => `${lang}: Wir empfehlen hier ein anderes Modell (${size}). Sprich beim Laden einfach weiter; bis es bereit ist, läuft dein jetziges weiter.`,
  modelOfferBetterReady: (lang) => `${lang}: Wir empfehlen hier ein anderes Modell. Es ist schon auf deinem Computer, ein Download entfällt.`,
  modelOfferNone: (lang) => `${lang}: Kein Offline-Modell erkennt diese Sprache bisher zuverlässig genug. Wähle in der Tabelle auf dieser Seite eine andere Engine oder den Cloud-Kanal, dann übernimmt der Server.`,
  sttModelReady: (model) => `Lokales Modell bereit: ${model}`,
};

// ja (日本語) — 10/10 translated;
// the rest inherit en by construction (owner 2026-08-14, 17 册 §0-bis).
const SETTINGS_MSG_JA: SettingsMsg = {
  ...SETTINGS_MSG_EN,
  modelDownloadSize: (size) => `モデルをダウンロード（約 ${size}、一度だけ）`,
  modelResume: (pct) => `ダウンロードを再開（${pct} 完了）`,
  modelFiles: (done, total) => `ファイル ${done} / ${total}`,
  modelEtaMinutes: (n) => `残り約 ${n} 分`,
  modelResumedFrom: (size) => `再開 — ${size} はすでにディスクにありました`,
  modelOfferMissing: (lang, size) => `${lang}：この言語のオフラインモデル（${size}）をダウンロードすると、クラウドを使わずこのパソコンだけで文字起こしできます。`,
  modelOfferBetter: (lang, size) => `${lang}：この言語には別のモデル（${size}）をおすすめします。ダウンロード中もそのまま話せて、準備が整うまでは今のモデルが使われます。`,
  modelOfferBetterReady: (lang) => `${lang}：この言語には別のモデルをおすすめします。すでにこのパソコンにあるため、ダウンロードは不要です。`,
  modelOfferNone: (lang) => `${lang}：この言語に十分対応できるオフラインモデルがまだありません。このページの表で別のエンジンを選ぶか、サーバーで処理するクラウド経由に切り替えてください。`,
  sttModelReady: (model) => `ローカルモデルの準備完了：${model}`,
};

// ko (한국어) — 10/10 translated;
// the rest inherit en by construction (owner 2026-08-14, 17 册 §0-bis).
const SETTINGS_MSG_KO: SettingsMsg = {
  ...SETTINGS_MSG_EN,
  modelDownloadSize: (size) => `모델 내려받기(약 ${size}, 한 번만)`,
  modelResume: (pct) => `이어받기(${pct} 완료)`,
  modelFiles: (done, total) => `파일 ${done} / ${total}`,
  modelEtaMinutes: (n) => `약 ${n}분 남음`,
  modelResumedFrom: (size) => `이어받기 — 디스크에 이미 ${size} 있었습니다`,
  modelOfferMissing: (lang, size) => `${lang}: 이 언어의 오프라인 모델(${size})을 내려받으면 클라우드 없이 이 컴퓨터에서 바로 받아쓸 수 있습니다.`,
  modelOfferBetter: (lang, size) => `${lang}: 이 언어에는 다른 모델(${size})을 권합니다. 내려받는 동안에도 평소처럼 말할 수 있고, 준비되기 전까지는 지금 모델을 그대로 씁니다.`,
  modelOfferBetterReady: (lang) => `${lang}: 이 언어에는 다른 모델을 권합니다. 이미 이 컴퓨터에 있어 따로 내려받을 필요가 없습니다.`,
  modelOfferNone: (lang) => `${lang}: 이 언어를 충분히 잘 알아듣는 오프라인 모델이 아직 없습니다. 이 페이지 표에서 다른 엔진을 고르거나 서버가 처리하는 클라우드 채널을 사용하세요.`,
  sttModelReady: (model) => `로컬 모델 준비됨: ${model}`,
};

// ru (Русский) — 10/10 translated;
// the rest inherit en by construction (owner 2026-08-14, 17 册 §0-bis).
const SETTINGS_MSG_RU: SettingsMsg = {
  ...SETTINGS_MSG_EN,
  modelDownloadSize: (size) => `Скачать модель (около ${size}, один раз)`,
  modelResume: (pct) => `Продолжить скачивание (${pct} готово)`,
  modelFiles: (done, total) => `Файл ${done} из ${total}`,
  modelEtaMinutes: (n) => `осталось около ${n} мин`,
  modelResumedFrom: (size) => `продолжено — ${size} уже было на диске`,
  modelOfferMissing: (lang, size) => `${lang}: скачайте офлайн-модель (${size}), и этот компьютер будет переводить речь в текст без облака.`,
  modelOfferBetter: (lang, size) => `${lang}: для этого языка мы советуем другую модель (${size}). Говорите как обычно во время загрузки: текущая модель работает, пока новая не готова.`,
  modelOfferBetterReady: (lang) => `${lang}: для этого языка мы советуем другую модель. Она уже есть на этом компьютере, скачивать не нужно.`,
  modelOfferNone: (lang) => `${lang}: наши офлайн-модели пока недостаточно хорошо распознают этот язык. Выберите другой движок в таблице на этой странице или переключитесь на облачный канал для распознавания на сервере.`,
  sttModelReady: (model) => `Локальная модель готова: ${model}`,
};

export const SETTINGS_MSG_BY_LOCALE: Record<UiLocale, SettingsMsg> = {
  'en': SETTINGS_MSG_EN,
  'zh-CN': SETTINGS_MSG_ZH_CN,
  'zh-TW': SETTINGS_MSG_ZH_TW,
  'fr': SETTINGS_MSG_FR,
  'es': SETTINGS_MSG_ES,
  'de': SETTINGS_MSG_DE,
  'ja': SETTINGS_MSG_JA,
  'ko': SETTINGS_MSG_KO,
  'ru': SETTINGS_MSG_RU,
};

const TL_BATCH_MSG_EN: TlBatchMsg = {
  selCount: (n) => `${n} selected`,
  selImgHint: (selected, images) =>
    `${images} of the ${selected} selected are pictures and will be skipped on copy`,
  copiedWithSkip: (copied, skipped) =>
    `Copied ${copied} · skipped ${skipped} ${skipped === 1 ? 'picture' : 'pictures'}`,
  copied: (n) => `${CATALOGUE.en.copied} ${n}`,
  nothingToCopy: (selected) => `Nothing to copy · all ${selected} selected are pictures`,
};

// zh-CN (中文) — 5/5 translated;
// the rest inherit en by construction (owner 2026-08-14, 17 册 §0-bis).
const TL_BATCH_MSG_ZH_CN: TlBatchMsg = {
  ...TL_BATCH_MSG_EN,
  selCount: (n) => `已选 ${n} 条`,
  selImgHint: (selected, images) => `选中的 ${selected} 条里有 ${images} 条是图片，复制时会跳过`,
  copiedWithSkip: (copied, skipped) =>
    `${CATALOGUE['zh-CN'].copied} ${copied} 条 · 跳过 ${skipped} 条图片`,
  copied: (n) => `${CATALOGUE['zh-CN'].copied} ${n} 条`,
  nothingToCopy: (selected) => `没有可复制的文本 · 选中的 ${selected} 条都是图片`,
};

// zh-TW (繁體中文) — 5/5 translated;
// the rest inherit en by construction (owner 2026-08-14, 17 册 §0-bis).
const TL_BATCH_MSG_ZH_TW: TlBatchMsg = {
  ...TL_BATCH_MSG_EN,
  selCount: (n) => `已選 ${n} 筆`,
  selImgHint: (selected, images) =>
      `選取的 ${selected} 筆裡有 ${images} 筆是圖片，複製時會略過`,
  copiedWithSkip: (copied, skipped) =>
      `${CATALOGUE['zh-TW'].copied} ${copied} 筆 · 略過 ${skipped} 筆圖片`,
  copied: (n) => `${CATALOGUE['zh-TW'].copied} ${n} 筆`,
  nothingToCopy: (selected) => `沒有可複製的文字 · 選取的 ${selected} 筆都是圖片`,
};

// fr (Français) — 5/5 translated;
// the rest inherit en by construction (owner 2026-08-14, 17 册 §0-bis).
const TL_BATCH_MSG_FR: TlBatchMsg = {
  ...TL_BATCH_MSG_EN,
  selCount: (n) => `${n} sélectionné(s)`,
  selImgHint: (selected, images) =>
      `${images} des ${selected} éléments sélectionnés sont des images et seront ignorés à la copie`,
  copiedWithSkip: (copied, skipped) =>
      `${copied} copié(s) · ${skipped} image(s) ignorée(s)`,
  copied: (n) => `${CATALOGUE.fr.copied} ${n}`,
  nothingToCopy: (selected) => `Rien à copier · les ${selected} éléments sélectionnés sont tous des images`,
};

// es (Español) — 5/5 translated;
// the rest inherit en by construction (owner 2026-08-14, 17 册 §0-bis).
const TL_BATCH_MSG_ES: TlBatchMsg = {
  ...TL_BATCH_MSG_EN,
  selCount: (n) => `${n} seleccionado(s)`,
  selImgHint: (selected, images) =>
      `${images} de los ${selected} elementos seleccionados son imágenes y se omitirán al copiar`,
  copiedWithSkip: (copied, skipped) =>
      `${copied} copiado(s) · ${skipped} imagen(es) omitida(s)`,
  copied: (n) => `${CATALOGUE.es.copied} ${n}`,
  nothingToCopy: (selected) => `Nada que copiar · los ${selected} elementos seleccionados son todos imágenes`,
};

// de (Deutsch) — 5/5 translated;
// the rest inherit en by construction (owner 2026-08-14, 17 册 §0-bis).
const TL_BATCH_MSG_DE: TlBatchMsg = {
  ...TL_BATCH_MSG_EN,
  selCount: (n) => `${n} ausgewählt`,
  selImgHint: (selected, images) =>
      `${images} der ${selected} ausgewählten Einträge sind Bilder und werden beim Kopieren übersprungen`,
  copiedWithSkip: (copied, skipped) =>
      `${copied} kopiert · ${skipped} Bild(er) übersprungen`,
  copied: (n) => `${CATALOGUE.de.copied} ${n}`,
  nothingToCopy: (selected) => `Nichts zu kopieren · alle ${selected} ausgewählten Einträge sind Bilder`,
};

// ja (日本語) — 5/5 translated;
// the rest inherit en by construction (owner 2026-08-14, 17 册 §0-bis).
const TL_BATCH_MSG_JA: TlBatchMsg = {
  ...TL_BATCH_MSG_EN,
  selCount: (n) => `${n}件選択中`,
  selImgHint: (selected, images) =>
    `選択した${selected}件のうち${images}件は画像のため、コピー時にスキップされます`,
  copiedWithSkip: (copied, skipped) =>
    `${copied}件をコピー · 画像${skipped}件はスキップしました`,
  copied: (n) => `${n}件をコピーしました`,
  nothingToCopy: (selected) => `コピーできるテキストがありません · 選択した${selected}件はすべて画像です`,
};

// ko (한국어) — 5/5 translated;
// the rest inherit en by construction (owner 2026-08-14, 17 册 §0-bis).
const TL_BATCH_MSG_KO: TlBatchMsg = {
  ...TL_BATCH_MSG_EN,
  selCount: (n) => `${n}개 선택됨`,
  selImgHint: (selected, images) =>
    `선택한 ${selected}개 중 ${images}개는 이미지이므로 복사 시 건너뜁니다`,
  copiedWithSkip: (copied, skipped) =>
    `${copied}개 복사 · 이미지 ${skipped}개는 건너뛰었습니다`,
  copied: (n) => `${n}개를 복사했습니다`,
  nothingToCopy: (selected) => `복사할 텍스트가 없습니다 · 선택한 ${selected}개가 모두 이미지입니다`,
};

// ru (Русский) — 5/5 translated;
// the rest inherit en by construction (owner 2026-08-14, 17 册 §0-bis).
const TL_BATCH_MSG_RU: TlBatchMsg = {
  ...TL_BATCH_MSG_EN,
  selCount: (n) => `Выбрано: ${n}`,
  selImgHint: (selected, images) =>
      `Среди выбранных (${selected}) изображений: ${images} — при копировании они будут пропущены`,
  copiedWithSkip: (copied, skipped) =>
      `Скопировано: ${copied} · пропущено изображений: ${skipped}`,
  copied: (n) => `${CATALOGUE.ru.copied} ${n}`,
  nothingToCopy: (selected) => `Копировать нечего · все выбранные (${selected}) — изображения`,
};

export const TL_BATCH_MSG_BY_LOCALE: Record<UiLocale, TlBatchMsg> = {
  'en': TL_BATCH_MSG_EN,
  'zh-CN': TL_BATCH_MSG_ZH_CN,
  'zh-TW': TL_BATCH_MSG_ZH_TW,
  'fr': TL_BATCH_MSG_FR,
  'es': TL_BATCH_MSG_ES,
  'de': TL_BATCH_MSG_DE,
  'ja': TL_BATCH_MSG_JA,
  'ko': TL_BATCH_MSG_KO,
  'ru': TL_BATCH_MSG_RU,
};

const TL_RETENTION_MSG_EN: TlRetentionMsg = {
  keptNote: (kept, when) =>
    `This computer keeps only the most recent entries: ${kept} are stored here, and everything before ${when} has been removed from it.`,
  searchNoneTrimmed: (kept, when) =>
    `No matching entries. The search covers only the ${kept} entries kept on this computer — everything before ${when} has been removed from it.`,
};

// zh-CN (中文) — 2/2 translated;
// the rest inherit en by construction (owner 2026-08-14, 17 册 §0-bis).
const TL_RETENTION_MSG_ZH_CN: TlRetentionMsg = {
  ...TL_RETENTION_MSG_EN,
  keptNote: (kept, when) => `这台电脑只保留最近的记录：目前存有 ${kept} 条，${when} 之前的记录已从本机清除。`,
  searchNoneTrimmed: (kept, when) => `没有匹配的条目。搜索范围只有本机保留的 ${kept} 条，${when} 之前的记录已从本机清除。`,
};

// zh-TW (繁體中文) — 2/2 translated;
// the rest inherit en by construction (owner 2026-08-14, 17 册 §0-bis).
const TL_RETENTION_MSG_ZH_TW: TlRetentionMsg = {
  ...TL_RETENTION_MSG_EN,
  keptNote: (kept, when) =>
    `這台電腦只保留最近的記錄：目前存有 ${kept} 筆，${when} 之前的已從本機清除。`,
  searchNoneTrimmed: (kept, when) =>
    `沒有符合的項目。搜尋範圍只有本機保留的 ${kept} 筆，${when} 之前的記錄已從本機清除。`,
};

// fr (Français) — 2/2 translated;
// the rest inherit en by construction (owner 2026-08-14, 17 册 §0-bis).
const TL_RETENTION_MSG_FR: TlRetentionMsg = {
  ...TL_RETENTION_MSG_EN,
  keptNote: (kept, when) =>
    `Cet ordinateur ne conserve que les entrées les plus récentes : ${kept} y sont stockées, et tout ce qui précède ${when} en a été supprimé.`,
  searchNoneTrimmed: (kept, when) =>
    `Aucune entrée correspondante. La recherche ne porte que sur les ${kept} entrées conservées sur cet ordinateur — tout ce qui précède ${when} en a été supprimé.`,
};

// es (Español) — 2/2 translated;
// the rest inherit en by construction (owner 2026-08-14, 17 册 §0-bis).
const TL_RETENTION_MSG_ES: TlRetentionMsg = {
  ...TL_RETENTION_MSG_EN,
  keptNote: (kept, when) =>
    `Este ordenador solo conserva las entradas más recientes: hay ${kept} almacenadas aquí y todo lo anterior a ${when} se ha eliminado de él.`,
  searchNoneTrimmed: (kept, when) =>
    `No hay entradas coincidentes. La búsqueda solo abarca las ${kept} entradas conservadas en este ordenador; todo lo anterior a ${when} se ha eliminado.`,
};

// de (Deutsch) — 2/2 translated;
// the rest inherit en by construction (owner 2026-08-14, 17 册 §0-bis).
const TL_RETENTION_MSG_DE: TlRetentionMsg = {
  ...TL_RETENTION_MSG_EN,
  keptNote: (kept, when) =>
    `Dieser Computer behält nur die neuesten Einträge: ${kept} sind hier gespeichert, alles vor ${when} wurde von ihm entfernt.`,
  searchNoneTrimmed: (kept, when) =>
    `Keine passenden Einträge. Die Suche umfasst nur die ${kept} auf diesem Computer behaltenen Einträge — alles vor ${when} wurde entfernt.`,
};

// ja (日本語) — 2/2 translated;
// the rest inherit en by construction (owner 2026-08-14, 17 册 §0-bis).
const TL_RETENTION_MSG_JA: TlRetentionMsg = {
  ...TL_RETENTION_MSG_EN,
  keptNote: (kept, when) =>
    `このパソコンには最近の記録だけを保存しています：現在 ${kept} 件。${when} より前の記録は本機から削除されました。`,
  searchNoneTrimmed: (kept, when) =>
    `一致する項目はありません。検索対象は本機に残っている ${kept} 件のみで、${when} より前の記録は削除されています。`,
};

// ko (한국어) — 2/2 translated;
// the rest inherit en by construction (owner 2026-08-14, 17 册 §0-bis).
const TL_RETENTION_MSG_KO: TlRetentionMsg = {
  ...TL_RETENTION_MSG_EN,
  keptNote: (kept, when) =>
    `이 컴퓨터에는 최근 기록만 보관합니다: 현재 ${kept}개. ${when} 이전 기록은 이 컴퓨터에서 삭제되었습니다.`,
  searchNoneTrimmed: (kept, when) =>
    `일치하는 항목이 없습니다. 검색 범위는 이 컴퓨터에 남아 있는 ${kept}개이며, ${when} 이전 기록은 삭제되었습니다.`,
};

// ru (Русский) — 2/2 translated;
// the rest inherit en by construction (owner 2026-08-14, 17 册 §0-bis).
const TL_RETENTION_MSG_RU: TlRetentionMsg = {
  ...TL_RETENTION_MSG_EN,
  keptNote: (kept, when) =>
    `На этом компьютере хранятся только последние записи: сейчас их ${kept}, всё до ${when} с него удалено.`,
  searchNoneTrimmed: (kept, when) =>
    `Совпадений нет. Поиск охватывает только ${kept} записей, оставшихся на этом компьютере, — всё до ${when} удалено.`,
};

export const TL_RETENTION_MSG_BY_LOCALE: Record<UiLocale, TlRetentionMsg> = {
  'en': TL_RETENTION_MSG_EN,
  'zh-CN': TL_RETENTION_MSG_ZH_CN,
  'zh-TW': TL_RETENTION_MSG_ZH_TW,
  'fr': TL_RETENTION_MSG_FR,
  'es': TL_RETENTION_MSG_ES,
  'de': TL_RETENTION_MSG_DE,
  'ja': TL_RETENTION_MSG_JA,
  'ko': TL_RETENTION_MSG_KO,
  'ru': TL_RETENTION_MSG_RU,
};

const TL_METRICS_MSG_EN: TlMetricsMsg = {
  wordCount: (n) => `${n} ${n === 1 ? 'word' : 'words'}`,
};

// zh-CN (中文) — 1/1 translated;
// the rest inherit en by construction (owner 2026-08-14, 17 册 §0-bis).
const TL_METRICS_MSG_ZH_CN: TlMetricsMsg = {
  ...TL_METRICS_MSG_EN,
  wordCount: (n) => `${n} 字`,
};

// zh-TW (繁體中文) — 1/1 translated;
// the rest inherit en by construction (owner 2026-08-14, 17 册 §0-bis).
const TL_METRICS_MSG_ZH_TW: TlMetricsMsg = {
  ...TL_METRICS_MSG_EN,
  wordCount: (n) => `${n} 字`,
};

// fr (Français) — 1/1 translated;
// the rest inherit en by construction (owner 2026-08-14, 17 册 §0-bis).
const TL_METRICS_MSG_FR: TlMetricsMsg = {
  ...TL_METRICS_MSG_EN,
  wordCount: (n) => `${n} ${n === 1 ? 'mot' : 'mots'}`,
};

// es (Español) — 1/1 translated;
// the rest inherit en by construction (owner 2026-08-14, 17 册 §0-bis).
const TL_METRICS_MSG_ES: TlMetricsMsg = {
  ...TL_METRICS_MSG_EN,
  wordCount: (n) => `${n} ${n === 1 ? 'palabra' : 'palabras'}`,
};

// de (Deutsch) — 1/1 translated;
// the rest inherit en by construction (owner 2026-08-14, 17 册 §0-bis).
const TL_METRICS_MSG_DE: TlMetricsMsg = {
  ...TL_METRICS_MSG_EN,
  wordCount: (n) => `${n} ${n === 1 ? 'Wort' : 'Wörter'}`,
};

// ja (日本語) — 1/1 translated;
// the rest inherit en by construction (owner 2026-08-14, 17 册 §0-bis).
const TL_METRICS_MSG_JA: TlMetricsMsg = {
  ...TL_METRICS_MSG_EN,
  wordCount: (n) => `${n}文字`,
};

// ko (한국어) — 1/1 translated;
// the rest inherit en by construction (owner 2026-08-14, 17 册 §0-bis).
const TL_METRICS_MSG_KO: TlMetricsMsg = {
  ...TL_METRICS_MSG_EN,
  wordCount: (n) => `${n}자`,
};

// ru (Русский) — 1/1 translated;
// the rest inherit en by construction (owner 2026-08-14, 17 册 §0-bis).
const TL_METRICS_MSG_RU: TlMetricsMsg = {
  ...TL_METRICS_MSG_EN,
  wordCount: (n) => `Слов: ${n}`,
};

export const TL_METRICS_MSG_BY_LOCALE: Record<UiLocale, TlMetricsMsg> = {
  'en': TL_METRICS_MSG_EN,
  'zh-CN': TL_METRICS_MSG_ZH_CN,
  'zh-TW': TL_METRICS_MSG_ZH_TW,
  'fr': TL_METRICS_MSG_FR,
  'es': TL_METRICS_MSG_ES,
  'de': TL_METRICS_MSG_DE,
  'ja': TL_METRICS_MSG_JA,
  'ko': TL_METRICS_MSG_KO,
  'ru': TL_METRICS_MSG_RU,
};
