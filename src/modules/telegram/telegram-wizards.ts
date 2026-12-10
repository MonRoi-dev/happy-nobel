import fs from 'node:fs';
import path from 'node:path';
import { createConversation, type Conversation, type ConversationFlavor } from '@grammyjs/conversations';
import { InlineKeyboard, type Context, type Bot } from 'grammy';
import { extractText, getDocumentProxy } from 'unpdf';
import { z } from 'zod';
import {
  getExtendedUserProfile,
  replaceExtendedUserProfile,
  type AppDatabase,
} from '../../db/index.ts';
import { searchFilters, userProfiles } from '../../db/schema.ts';
import type { IConfigStore, SafeResult } from '../config-store/index.ts';
import type { IHhHybridService } from '../hh-hybrid/index.ts';
import type { ILlmService } from '../llm/index.ts';
import { extractApplicantProfileFields } from '../parser/index.ts';
import {
  buildBlacklistKeyboard,
  buildBlacklistText,
  escapeHtml,
  formatBytes,
} from './telegram-blacklist.ts';

export type BotContext = ConversationFlavor<Context>;
export type BotConversation = Conversation<BotContext, Context>;

export const SEARCH_SCHEDULES = [
  'remote',
  'fullDay',
  'shift',
  'flexible',
  'flyInFlyOut',
] as const;

export type SearchSchedule = (typeof SEARCH_SCHEDULES)[number];

export const SearchQueryTextSchema = z
  .string()
  .trim()
  .min(2, 'Поисковый запрос должен содержать минимум 2 символа.')
  .refine((val) => val !== '-', 'Поисковый запрос не может быть "-".');

export const SearchExcludedWordsSchema = z
  .string()
  .trim()
  .transform((val) => (val === '-' || val.length === 0 ? null : val));

export const SearchAreaIdSchema = z
  .string()
  .trim()
  .refine(
    (val) => val === '-' || /^\d+$/.test(val),
    'Код региона должен состоять только из цифр (например: 113 или 1) либо "-".'
  )
  .transform((val) => (val === '-' ? null : val));

export const SearchScheduleSchema = z
  .string()
  .trim()
  .refine(
    (val) => val === '-' || (SEARCH_SCHEDULES as readonly string[]).includes(val),
    `График работы должен быть одним из: ${SEARCH_SCHEDULES.join(', ')} или "-".`
  )
  .transform((val): SearchSchedule | null => (val === '-' ? null : (val as SearchSchedule)));

export const SearchSalarySchema = z
  .string()
  .trim()
  .refine(
    (val) => val === '-' || (/^\d+$/.test(val) && Number.parseInt(val, 10) > 0),
    'Минимальная зарплата должна быть положительным целым числом либо "-".'
  )
  .transform((val) => (val === '-' ? null : Number.parseInt(val, 10)));

export interface SearchFilterRawInputs {
  readonly queryText: string;
  readonly excludedWords: string;
  readonly areaId: string;
  readonly schedule: string;
  readonly salaryFrom: string;
}

export interface ValidatedSearchFilterInputs {
  readonly queryText: string;
  readonly excludedWords: string | null;
  readonly areaId: string | null;
  readonly schedule: SearchSchedule | null;
  readonly salaryFrom: number | null;
}

export function validateSearchFilterInputs(
  input: SearchFilterRawInputs
): SafeResult<ValidatedSearchFilterInputs> {
  const queryRes = SearchQueryTextSchema.safeParse(input.queryText);
  if (!queryRes.success) {
    return {
      data: null,
      error: queryRes.error.issues[0]?.message ?? 'Некорректный поисковый запрос.',
    };
  }

  const excludedRes = SearchExcludedWordsSchema.safeParse(input.excludedWords);
  if (!excludedRes.success) {
    return {
      data: null,
      error: excludedRes.error.issues[0]?.message ?? 'Некорректные слова-исключения.',
    };
  }

  const areaRes = SearchAreaIdSchema.safeParse(input.areaId);
  if (!areaRes.success) {
    return {
      data: null,
      error: areaRes.error.issues[0]?.message ?? 'Некорректный код региона.',
    };
  }

  const scheduleRes = SearchScheduleSchema.safeParse(input.schedule);
  if (!scheduleRes.success) {
    return {
      data: null,
      error: scheduleRes.error.issues[0]?.message ?? 'Некорректный график работы.',
    };
  }

  const salaryRes = SearchSalarySchema.safeParse(input.salaryFrom);
  if (!salaryRes.success) {
    return {
      data: null,
      error: salaryRes.error.issues[0]?.message ?? 'Некорректная зарплата.',
    };
  }

  return {
    data: {
      queryText: queryRes.data,
      excludedWords: excludedRes.data,
      areaId: areaRes.data,
      schedule: scheduleRes.data,
      salaryFrom: salaryRes.data,
    },
    error: null,
  };
}

export interface DailyLimitParseResult {
  readonly limit: number;
  readonly wasClampedUpper: boolean;
}

const MAX_UPLOAD_BYTES = 5 * 1024 * 1024;
const PDF_MAGIC_HEADER = '%PDF-';

export function parseAndClampDailyLimit(rawInput: string): SafeResult<DailyLimitParseResult> {
  const trimmed = rawInput.trim();
  if (!/^-?\d+$/.test(trimmed)) {
    return { data: null, error: 'Введите целое число от 1 до 100.' };
  }

  const numeric = Number.parseInt(trimmed, 10);
  if (Number.isNaN(numeric) || numeric < 1) {
    return { data: null, error: 'Лимит должен быть не меньше 1 отклика в сутки.' };
  }

  if (numeric > 100) {
    return {
      data: {
        limit: 100,
        wasClampedUpper: true,
      },
      error: null,
    };
  }

  return {
    data: {
      limit: numeric,
      wasClampedUpper: false,
    },
    error: null,
  };
}

export function parseAndClampMinMatchScore(rawInput: string): SafeResult<number> {
  const trimmed = rawInput.trim();
  if (!/^-?\d+$/.test(trimmed)) {
    return { data: null, error: 'Введите целое число от 0 до 100.' };
  }

  const numeric = Number.parseInt(trimmed, 10);
  if (Number.isNaN(numeric) || numeric < 0 || numeric > 100) {
    return { data: null, error: 'Порог совпадения должен быть от 0 до 100.' };
  }

  return {
    data: numeric,
    error: null,
  };
}

export async function extractPdfResumeText(buffer: Uint8Array): Promise<SafeResult<string>> {
  if (buffer.byteLength === 0 || buffer.byteLength > MAX_UPLOAD_BYTES) {
    return {
      data: null,
      error: 'Размер PDF-файла превышает допустимый лимит (5 МБ) или файл пуст.',
    };
  }

  const headerAscii = new TextDecoder('ascii').decode(buffer.subarray(0, 5));
  if (headerAscii !== PDF_MAGIC_HEADER) {
    return {
      data: null,
      error: 'Файл не является корректным PDF-документом (неверная сигнатура).',
    };
  }

  try {
    const pdf = await getDocumentProxy(buffer);
    try {
      const { text } = await extractText(pdf, { mergePages: true });
      const cleaned = text.trim();
      if (cleaned.length < 10) {
        return { data: null, error: 'Не удалось извлечь текст из PDF-файла.' };
      }
      return { data: cleaned, error: null };
    } finally {
      await pdf.cleanup();
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Ошибка чтения PDF';
    return { data: null, error: message };
  }
}

export function saveUploadedResumePdf(
  buffer: Uint8Array,
  rawFileName = 'candidate-cv.pdf',
  customDir?: string
): SafeResult<string> {
  if (buffer.byteLength === 0 || buffer.byteLength > MAX_UPLOAD_BYTES) {
    return {
      data: null,
      error: 'Размер PDF-файла превышает допустимый лимит (5 МБ) или файл пуст.',
    };
  }

  const headerAscii = new TextDecoder('ascii').decode(buffer.subarray(0, 5));
  if (headerAscii !== PDF_MAGIC_HEADER) {
    return {
      data: null,
      error: 'Файл не является корректным PDF-документом (неверная сигнатура).',
    };
  }

  try {
    const targetDir = path.resolve(customDir ?? path.join(process.cwd(), 'data', 'resumes'));
    fs.mkdirSync(targetDir, { recursive: true });

    const baseName = path.basename(rawFileName).replace(/[^a-zA-Z0-9._-]/g, '_');
    const safeFileName = baseName.toLowerCase().endsWith('.pdf') && baseName.length > 4
      ? baseName
      : 'candidate-cv.pdf';
    const resolvedPath = path.resolve(targetDir, safeFileName);

    if (!resolvedPath.startsWith(targetDir + path.sep)) {
      return { data: null, error: 'Недопустимый путь сохранения PDF-файла.' };
    }

    fs.writeFileSync(resolvedPath, buffer);
    return { data: resolvedPath, error: null };
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Ошибка сохранения PDF на диск';
    return { data: null, error: message };
  }
}

export interface EnsureResumePdfOptions {
  readonly resumePdfPath?: string | null;
  readonly resumeTelegramFileId?: string | null;
  readonly targetDir?: string;
  readonly getFilePathFn: (fileId: string) => Promise<string | null>;
  readonly downloadFileFn: (remoteFilePath: string) => Promise<Uint8Array>;
}

export async function ensureResumePdfOnDisk(
  options: EnsureResumePdfOptions
): Promise<SafeResult<string>> {
  if (options.resumePdfPath && fs.existsSync(options.resumePdfPath)) {
    return { data: options.resumePdfPath, error: null };
  }

  if (!options.resumeTelegramFileId) {
    return {
      data: null,
      error: 'PDF-файл резюме не загружен в бота. Отправьте PDF через /resume.',
    };
  }

  try {
    const remotePath = await options.getFilePathFn(options.resumeTelegramFileId);
    if (!remotePath) {
      return { data: null, error: 'Не удалось получить путь к PDF-резюме из Telegram.' };
    }
    const bytes = await options.downloadFileFn(remotePath);
    return saveUploadedResumePdf(bytes, 'candidate-cv.pdf', options.targetDir);
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Ошибка скачивания PDF из Telegram';
    return { data: null, error: message };
  }
}

export async function buildLlmStatusText(llm: ILlmService): Promise<string> {
  const statusRes = await llm.inspectStatus();
  if (statusRes.error || !statusRes.data) {
    return [
      '🧠 <b>Панель управления LLM (Ollama)</b>',
      '',
      `❌ Ошибка проверки статуса: ${escapeHtml(statusRes.error ?? 'Unknown error')}`,
    ].join('\n');
  }

  const s = statusRes.data;
  const onlineStatus = s.isOnline
    ? `🟢 Доступен (${s.pingMs} мс)`
    : `🔴 Недоступен (${escapeHtml(s.error ?? 'Connection error')})`;

  let modelStatus = '🔴 Не найдена на сервере';
  if (s.isConfiguredModelLoaded) {
    const activeInfo = s.activeModels.find((m) =>
      m.name.toLowerCase().includes(s.configuredModel.toLowerCase())
    );
    const vram = activeInfo?.sizeVram ? ` [VRAM: ${formatBytes(activeInfo.sizeVram)}]` : '';
    modelStatus = `🟢 Загружена в память${vram}`;
  } else if (s.isConfiguredModelInstalled) {
    modelStatus = '🟡 Установлена (в режиме ожидания)';
  }

  const activeList = s.activeModels.map((m) => m.name).join(', ') || 'нет';
  const modeLabel =
    s.gamingMode === 'on'
      ? '🎮 Всегда NPU (ВКЛ)'
      : s.gamingMode === 'off'
        ? '🚀 Всегда GPU (ВЫКЛ)'
        : '⚡ Авто (по нагрузке 3D GPU)';
  const providerBadge =
    s.activeProvider === 'cloud'
      ? '☁️ Cloud API (NVIDIA / OpenAI)'
      : s.activeProvider === 'npu'
        ? '⚡ Intel NPU (OpenVINO)'
        : '🚀 Дискретная GPU (Ollama)';
  const gpuLoadStr =
    typeof s.gpu3dLoadPct === 'number'
      ? `${s.gpu3dLoadPct.toFixed(1)}% (VRAM: ${Math.round(s.vramUsedMb ?? 0)} МБ)`
      : 'н/д';

  return [
    '🧠 <b>Панель управления и статус LLM (Ollama / OpenVINO NPU)</b>',
    '',
    `<b>Игровой режим:</b> ${modeLabel}`,
    `<b>Активный движок:</b> ${providerBadge}`,
    `<b>Нагрузка 3D GPU:</b> ${escapeHtml(gpuLoadStr)}`,
    `<b>Хост (Base URL):</b> <code>${escapeHtml(s.baseUrl)}</code>`,
    `<b>Статус сервиса:</b> ${onlineStatus}`,
    `<b>Текущая модель:</b> <code>${escapeHtml(s.configuredModel)}</code>`,
    `<b>Статус модели:</b> ${modelStatus}`,
    `<b>Активно в VRAM:</b> ${escapeHtml(activeList)}`,
    `<b>Всего моделей на хосте:</b> ${s.installedModels.length}`,
  ].join('\n');
}

export function buildLlmStatusKeyboard(configStore?: IConfigStore): InlineKeyboard {
  const rawMode =
    configStore && typeof configStore.getGamingMode === 'function'
      ? (configStore.getGamingMode().data ?? 'auto')
      : (configStore?.get('GAMING_MODE').data ?? 'auto');
  const modeBtnLabel =
    rawMode === 'on'
      ? '🎮 Игровой режим: ВКЛ (NPU)'
      : rawMode === 'off'
        ? '🚀 Игровой режим: ВЫКЛ (GPU)'
        : '⚡ Игровой режим: АВТО (GPU/NPU)';

  return new InlineKeyboard()
    .text('🔄 Обновить статус', 'menu:llm_refresh').row()
    .text(modeBtnLabel, 'menu:llm_toggle_gaming_mode').row()
    .text('📋 Выбрать модель из списка', 'menu:llm_select_installed').row()
    .text('✍️ Ввести имя модели вручную', 'menu:llm_set_model_manual').row()
    .text('🌐 Настроить Base URL', 'menu:llm_set_base_url').row()
    .text('🔙 Главное меню', 'menu:back_to_main');
}

export async function buildModelPickerKeyboard(
  llm: ILlmService,
  configStore: IConfigStore
): Promise<{ text: string; keyboard: InlineKeyboard }> {
  const listRes = await llm.listAvailableModels();
  const kb = new InlineKeyboard();

  if (listRes.error || !listRes.data || listRes.data.length === 0) {
    kb.text('✍️ Ввести вручную', 'menu:llm_set_model_manual').row()
      .text('🔙 Назад в меню LLM', 'menu:llm_status');

    const message = listRes.error
      ? `❌ Не удалось получить список моделей: ${escapeHtml(listRes.error)}`
      : '⚠️ На сервере Ollama не найдено ни одной установленной модели.';

    return {
      text: `${message}\n\nВы можете ввести название модели вручную или настроить Base URL:`,
      keyboard: kb,
    };
  }

  const currentModel = configStore.get('LLM_MODEL_NAME').data ?? '';

  for (let i = 0; i < listRes.data.length; i++) {
    const item = listRes.data[i]!;
    const isSelected =
      item.name.toLowerCase() === currentModel.toLowerCase() ||
      `${item.name}:latest`.toLowerCase() === currentModel.toLowerCase() ||
      item.name.toLowerCase() === `${currentModel}:latest`.toLowerCase();
    const marker = isSelected ? '✅ ' : '';
    const label = `${marker}${item.name} (${formatBytes(item.size)})`;
    kb.text(label, `menu:llm_pick:${i}`).row();
  }

  kb.text('✍️ Ввести другое имя вручную', 'menu:llm_set_model_manual').row()
    .text('🔙 Назад в меню LLM', 'menu:llm_status');

  return {
    text: '📋 <b>Выберите модель из установленных на сервере Ollama:</b>',
    keyboard: kb,
  };
}

export interface WizardDeps {
  readonly bot: Bot<BotContext>;
  readonly configStore: IConfigStore;
  readonly db: AppDatabase;
  readonly hhHybrid?: IHhHybridService;
  readonly llm?: ILlmService;
  readonly buildMainMenuText: () => string;
  readonly buildMainMenuKeyboard: () => InlineKeyboard;
  readonly buildLlmStatusText: () => Promise<string>;
  readonly buildLlmStatusKeyboard: () => InlineKeyboard;
  readonly buildAutomationSettingsText: () => string;
  readonly buildAutomationSettingsKeyboard: () => InlineKeyboard;
  readonly buildFiltersView?: () => { text: string; keyboard: InlineKeyboard };
  readonly onDailyLimitUpdated?: (newLimit: number) => Promise<void>;
}

export function createUploadResumeConversation(deps: WizardDeps) {
  return async (conversation: BotConversation, ctx: Context): Promise<void> => {
    await ctx.reply(
      '📄 Пришлите PDF-файл вашего резюме (до 5 МБ) или отправьте полный текст резюме обычным сообщением:'
    );

    const uploadCtx = await conversation.waitFor(['message:document', 'message:text']);
    let resumeRawText = '';
    let hhResumeTitle = 'Загруженное резюме';
    let savedPdfPath: string | null = null;
    let savedTelegramFileId: string | null = null;

    if (uploadCtx.message?.text) {
      resumeRawText = uploadCtx.message.text.trim();
    } else if (uploadCtx.message?.document) {
      const doc = uploadCtx.message.document;
      hhResumeTitle = doc.file_name ?? 'PDF Резюме';
      savedTelegramFileId = doc.file_id;
      const fileSize = doc.file_size ?? 0;

      if (fileSize > MAX_UPLOAD_BYTES) {
        await ctx.reply('❌ Файл превышает допустимый размер 5 МБ.');
        return;
      }

      const extracted = await conversation.external(async () => {
        const fileInfo = await deps.bot.api.getFile(doc.file_id);
        if (!fileInfo.file_path) {
          return { data: null, error: 'Не удалось получить путь к файлу в Telegram.' };
        }
        const token = deps.configStore.get('TG_BOT_TOKEN').data ?? '';
        const fileUrl = `https://api.telegram.org/file/bot${token}/${fileInfo.file_path}`;
        const response = await fetch(fileUrl);
        const arrayBuffer = await response.arrayBuffer();
        const bytes = new Uint8Array(arrayBuffer);
        const textRes = await extractPdfResumeText(bytes);
        if (textRes.error || !textRes.data) {
          return { data: null, error: textRes.error };
        }
        const pdfSaveRes = saveUploadedResumePdf(bytes, doc.file_name ?? 'candidate-cv.pdf');
        return {
          data: {
            text: textRes.data,
            pdfPath: pdfSaveRes.data,
          },
          error: null,
        };
      });

      if (extracted.error || !extracted.data) {
        await ctx.reply(`❌ ${extracted.error ?? 'Не удалось прочитать PDF-файл.'}`);
        return;
      }

      resumeRawText = extracted.data.text;
      savedPdfPath = extracted.data.pdfPath;
    }

    if (resumeRawText.length < 10) {
      await ctx.reply('❌ Текст резюме слишком короткий.');
      return;
    }

    await ctx.reply(
      '✍️ Введите дополнительные пожелания к стилю сопроводительных писем (или отправьте <code>-</code>, чтобы пропустить):',
      { parse_mode: 'HTML' }
    );
    const rulesMsg = await conversation.waitFor('message:text');
    const customPromptRules = rulesMsg.message.text.trim() === '-' ? null : rulesMsg.message.text.trim();

    await conversation.external(() => {
      const current = getExtendedUserProfile(deps.db);
      const extractedProfile = extractApplicantProfileFields(resumeRawText, current?.applicantName ?? undefined);
      replaceExtendedUserProfile(deps.db, {
        hhResumeTitle: current?.hhResumeTitle ?? hhResumeTitle,
        resumeRawText,
        customPromptRules,
        resumePdfPath: savedPdfPath ?? current?.resumePdfPath ?? null,
        resumeTelegramFileId: savedTelegramFileId ?? current?.resumeTelegramFileId ?? null,
        applicantName: extractedProfile.applicantName,
        applicantEmail: extractedProfile.applicantEmail ?? current?.applicantEmail ?? null,
        applicantPhone: extractedProfile.applicantPhone ?? current?.applicantPhone ?? null,
        applicantTelegram: extractedProfile.applicantTelegram ?? current?.applicantTelegram ?? null,
      });
    });

    const menuText = await conversation.external(() => deps.buildMainMenuText());
    const menuKb = await conversation.external(() => deps.buildMainMenuKeyboard());

    await ctx.reply('✅ Резюме и пожелания к стилю успешно сохранены в базу!');
    await ctx.reply(menuText, {
      parse_mode: 'HTML',
      reply_markup: menuKb,
    });
  };
}

export function createSearchFiltersConversation(deps: WizardDeps) {
  return async (conversation: BotConversation, ctx: Context): Promise<void> => {
    const showAfterAbortOrDone = async () => {
      if (deps.buildFiltersView) {
        const view = await conversation.external(() => deps.buildFiltersView!());
        await ctx.reply(view.text, {
          parse_mode: 'HTML',
          reply_markup: view.keyboard,
        });
        return;
      }
      const menuText = await conversation.external(() => deps.buildMainMenuText());
      const menuKb = await conversation.external(() => deps.buildMainMenuKeyboard());
      await ctx.reply(menuText, {
        parse_mode: 'HTML',
        reply_markup: menuKb,
      });
    };

    await ctx.reply(
      '🔍 <b>Добавление фильтра поиска вакансий</b>\nВведите ключевые слова, должность и стек (например: <code>Node.js TypeScript Backend</code>) или <code>-</code> для отмены:',
      { parse_mode: 'HTML' }
    );

    let queryText = '';
    while (true) {
      const queryMsg = await conversation.waitFor('message:text');
      const rawQuery = queryMsg.message.text.trim();
      if (rawQuery === '-' || rawQuery.toLowerCase() === 'cancel') {
        await ctx.reply('Добавление фильтра поиска отменено.');
        await showAfterAbortOrDone();
        return;
      }
      const queryRes = SearchQueryTextSchema.safeParse(rawQuery);
      if (queryRes.success) {
        queryText = queryRes.data;
        break;
      }
      await ctx.reply(
        `❌ ${escapeHtml(queryRes.error.issues[0]?.message ?? 'Некорректный запрос.')}\nПопробуйте снова или отправьте <code>-</code> для отмены:`,
        { parse_mode: 'HTML' }
      );
    }

    await ctx.reply(
      'Введите слова-исключения через запятую (например: <code>PHP, 1C, Junior</code>) или <code>-</code>, чтобы пропустить:',
      { parse_mode: 'HTML' }
    );
    const excludedMsg = await conversation.waitFor('message:text');
    const rawExcluded = excludedMsg.message.text.trim();
    if (rawExcluded.toLowerCase() === 'cancel') {
      await ctx.reply('Добавление фильтра поиска отменено.');
      await showAfterAbortOrDone();
      return;
    }
    const excludedRes = SearchExcludedWordsSchema.safeParse(rawExcluded);
    const excludedWords = excludedRes.success ? excludedRes.data : null;

    await ctx.reply(
      'Введите код региона HH.ru (например: <code>113</code> — Россия, <code>1</code> — Москва, или <code>-</code> для поиска везде):',
      { parse_mode: 'HTML' }
    );
    let areaId: string | null = null;
    while (true) {
      const areaMsg = await conversation.waitFor('message:text');
      const rawArea = areaMsg.message.text.trim();
      if (rawArea.toLowerCase() === 'cancel') {
        await ctx.reply('Добавление фильтра поиска отменено.');
        await showAfterAbortOrDone();
        return;
      }
      const areaRes = SearchAreaIdSchema.safeParse(rawArea);
      if (areaRes.success) {
        areaId = areaRes.data;
        break;
      }
      await ctx.reply(
        `❌ ${escapeHtml(areaRes.error.issues[0]?.message ?? 'Некорректный код региона.')}\nВведите число (например: <code>113</code>), <code>-</code> для пропуска или <code>cancel</code> для отмены:`,
        { parse_mode: 'HTML' }
      );
    }

    await ctx.reply(
      `Введите график работы (<code>${SEARCH_SCHEDULES.join('</code>, <code>')}</code>) или <code>-</code> для любого:`,
      { parse_mode: 'HTML' }
    );
    let schedule: SearchSchedule | null = null;
    while (true) {
      const scheduleMsg = await conversation.waitFor('message:text');
      const rawSchedule = scheduleMsg.message.text.trim();
      if (rawSchedule.toLowerCase() === 'cancel') {
        await ctx.reply('Добавление фильтра поиска отменено.');
        await showAfterAbortOrDone();
        return;
      }
      const scheduleRes = SearchScheduleSchema.safeParse(rawSchedule);
      if (scheduleRes.success) {
        schedule = scheduleRes.data;
        break;
      }
      await ctx.reply(
        `❌ ${escapeHtml(scheduleRes.error.issues[0]?.message ?? 'Некорректный график.')}\nДопустимо: <code>${SEARCH_SCHEDULES.join('</code>, <code>')}</code>, <code>-</code> или <code>cancel</code>:`,
        { parse_mode: 'HTML' }
      );
    }

    await ctx.reply(
      'Введите минимальную зарплату в рублях числом (например: <code>250000</code>) или <code>-</code>, чтобы не фильтровать:',
      { parse_mode: 'HTML' }
    );
    let salaryFrom: number | null = null;
    while (true) {
      const salaryMsg = await conversation.waitFor('message:text');
      const rawSalary = salaryMsg.message.text.trim();
      if (rawSalary.toLowerCase() === 'cancel') {
        await ctx.reply('Добавление фильтра поиска отменено.');
        await showAfterAbortOrDone();
        return;
      }
      const salaryRes = SearchSalarySchema.safeParse(rawSalary);
      if (salaryRes.success) {
        salaryFrom = salaryRes.data;
        break;
      }
      await ctx.reply(
        `❌ ${escapeHtml(salaryRes.error.issues[0]?.message ?? 'Некорректная зарплата.')}\nВведите положительное число, <code>-</code> или <code>cancel</code>:`,
        { parse_mode: 'HTML' }
      );
    }

    await conversation.external(() => {
      deps.db
        .insert(searchFilters)
        .values({
          queryText,
          excludedWords,
          areaId,
          schedule,
          salaryFrom,
          isActive: true,
        })
        .run();
    });

    await ctx.reply(`✅ Фильтр поиска «${escapeHtml(queryText)}» добавлен!`, {
      parse_mode: 'HTML',
    });
    await showAfterAbortOrDone();
  };
}

export function createDailyLimitConversation(deps: WizardDeps) {
  return async (conversation: BotConversation, ctx: Context): Promise<void> => {
    const currentLimit = await conversation.external(() => deps.configStore.getDailyLimit().data ?? 20);
    await ctx.reply(
      `🎯 Введите новый дневной лимит откликов (число от 1 до 100).\nТекущий лимит: ${currentLimit}`
    );

    const responseCtx = await conversation.waitFor('message:text');
    const rawText = responseCtx.message.text;

    const parsed = parseAndClampDailyLimit(rawText);
    if (parsed.error || !parsed.data) {
      await ctx.reply(`❌ ${parsed.error ?? 'Некорректное число.'}`);
      return;
    }

    if (parsed.data.wasClampedUpper) {
      await ctx.reply(
        '⚠️ Введено значение больше 100. В целях защиты аккаунта от блокировки HH.ru установлено максимальное безопасное значение: 100.'
      );
    }

    await conversation.external(async () => {
      deps.configStore.setDailyLimit(parsed.data!.limit);
      if (deps.onDailyLimitUpdated) {
        await deps.onDailyLimitUpdated(parsed.data!.limit);
      }
    });

    const menuText = await conversation.external(() => deps.buildMainMenuText());
    const menuKb = await conversation.external(() => deps.buildMainMenuKeyboard());

    await ctx.reply(`✅ Дневной лимит установлен: ${parsed.data.limit} откликов в сутки.`);
    await ctx.reply(menuText, {
      parse_mode: 'HTML',
      reply_markup: menuKb,
    });
  };
}

export function createLlmBaseUrlConversation(deps: WizardDeps) {
  return async (conversation: BotConversation, ctx: Context): Promise<void> => {
    const currentUrl = await conversation.external(
      () => deps.configStore.get('LLM_BASE_URL').data ?? 'http://127.0.0.1:11434'
    );
    await ctx.reply(
      `🌐 <b>Настройка адреса Ollama (LLM_BASE_URL)</b>\n\nТекущий адрес: <code>${escapeHtml(currentUrl)}</code>\n\nВведите новый URL (например, <code>http://127.0.0.1:11434</code>) или отправьте <code>-</code> для отмены:`,
      { parse_mode: 'HTML' }
    );

    const msg = await conversation.waitFor('message:text');
    const text = msg.message.text.trim();

    if (text === '-' || text.toLowerCase() === 'cancel') {
      await ctx.reply('Отмена изменения адреса.');
      const statusText = await conversation.external(() => deps.buildLlmStatusText());
      const statusKb = await conversation.external(() => deps.buildLlmStatusKeyboard());
      await ctx.reply(statusText, { parse_mode: 'HTML', reply_markup: statusKb });
      return;
    }

    const saveRes = await conversation.external(() => deps.configStore.set('LLM_BASE_URL', text));
    if (saveRes.error || !saveRes.data) {
      await ctx.reply(`❌ Некорректный URL: ${saveRes.error ?? 'Invalid URL'}`);
      const statusText = await conversation.external(() => deps.buildLlmStatusText());
      const statusKb = await conversation.external(() => deps.buildLlmStatusKeyboard());
      await ctx.reply(statusText, { parse_mode: 'HTML', reply_markup: statusKb });
      return;
    }

    await ctx.reply(`✅ Адрес сохранен: <code>${escapeHtml(saveRes.data)}</code>\nПроверяю подключение...`, {
      parse_mode: 'HTML',
    });

    const statusText = await conversation.external(() => deps.buildLlmStatusText());
    const statusKb = await conversation.external(() => deps.buildLlmStatusKeyboard());
    await ctx.reply(statusText, { parse_mode: 'HTML', reply_markup: statusKb });
  };
}

export function createLlmModelManualConversation(deps: WizardDeps) {
  return async (conversation: BotConversation, ctx: Context): Promise<void> => {
    const currentModel = await conversation.external(
      () => deps.configStore.get('LLM_MODEL_NAME').data ?? 'gemma4:64k'
    );
    await ctx.reply(
      `✍️ <b>Указание модели LLM вручную</b>\n\nТекущая модель: <code>${escapeHtml(currentModel)}</code>\n\nВведите точное название модели (например, <code>gemma4-64k:latest</code>) или отправьте <code>-</code> для отмены:`,
      { parse_mode: 'HTML' }
    );

    const msg = await conversation.waitFor('message:text');
    const text = msg.message.text.trim();

    if (text === '-' || text.toLowerCase() === 'cancel') {
      await ctx.reply('Отмена ввода.');
      const statusText = await conversation.external(() => deps.buildLlmStatusText());
      const statusKb = await conversation.external(() => deps.buildLlmStatusKeyboard());
      await ctx.reply(statusText, { parse_mode: 'HTML', reply_markup: statusKb });
      return;
    }

    const saveRes = await conversation.external(() => deps.configStore.set('LLM_MODEL_NAME', text));
    if (saveRes.error || !saveRes.data) {
      await ctx.reply(`❌ Ошибка сохранения модели: ${saveRes.error ?? 'Invalid model'}`);
      const statusText = await conversation.external(() => deps.buildLlmStatusText());
      const statusKb = await conversation.external(() => deps.buildLlmStatusKeyboard());
      await ctx.reply(statusText, { parse_mode: 'HTML', reply_markup: statusKb });
      return;
    }

    await ctx.reply(`✅ Модель сохранена: <code>${escapeHtml(saveRes.data)}</code>\nПроверяю статус модели...`, {
      parse_mode: 'HTML',
    });

    const statusText = await conversation.external(() => deps.buildLlmStatusText());
    const statusKb = await conversation.external(() => deps.buildLlmStatusKeyboard());
    await ctx.reply(statusText, { parse_mode: 'HTML', reply_markup: statusKb });
  };
}

export function createMinMatchScoreConversation(deps: WizardDeps) {
  return async (conversation: BotConversation, ctx: Context): Promise<void> => {
    await ctx.reply(
      '🎯 Введите минимальный порог совпадения ИИ (MIN_MATCH_SCORE) от 0 до 100 (или отправьте <code>-</code> для отмены):',
      { parse_mode: 'HTML' }
    );

    const msg = await conversation.waitFor('message:text');
    const text = msg.message.text.trim();

    if (text === '-' || text.toLowerCase() === 'cancel') {
      await ctx.reply('Отмена изменения порога.');
      const settingsText = await conversation.external(() => deps.buildAutomationSettingsText());
      const settingsKb = await conversation.external(() => deps.buildAutomationSettingsKeyboard());
      await ctx.reply(settingsText, { parse_mode: 'HTML', reply_markup: settingsKb });
      return;
    }

    const parseRes = parseAndClampMinMatchScore(text);
    if (parseRes.error || parseRes.data === null) {
      await ctx.reply(`❌ ${parseRes.error ?? 'Некорректное значение.'}`);
      const settingsText = await conversation.external(() => deps.buildAutomationSettingsText());
      const settingsKb = await conversation.external(() => deps.buildAutomationSettingsKeyboard());
      await ctx.reply(settingsText, { parse_mode: 'HTML', reply_markup: settingsKb });
      return;
    }

    const score = parseRes.data;
    await conversation.external(() => deps.configStore.setMinMatchScore(score));

    await ctx.reply(`✅ Минимальный порог совпадения ИИ установлен: ${score}/100.`);
    const settingsText = await conversation.external(() => deps.buildAutomationSettingsText());
    const settingsKb = await conversation.external(() => deps.buildAutomationSettingsKeyboard());
    await ctx.reply(settingsText, { parse_mode: 'HTML', reply_markup: settingsKb });
  };
}

export function createAddBlacklistCompanyConversation(deps: WizardDeps) {
  return async (conversation: BotConversation, ctx: Context): Promise<void> => {
    await ctx.reply(
      '🚫 Введите название компании для добавления в черный список (или отправьте <code>-</code> для отмены):',
      { parse_mode: 'HTML' }
    );

    const msg = await conversation.waitFor('message:text');
    const text = msg.message.text.trim();

    if (text === '-' || text.toLowerCase() === 'cancel') {
      await ctx.reply('Отмена добавления компании.');
      const blText = await conversation.external(() => buildBlacklistText(deps.configStore));
      const blKb = await conversation.external(() => buildBlacklistKeyboard(deps.configStore));
      await ctx.reply(blText, { parse_mode: 'HTML', reply_markup: blKb });
      return;
    }

    const addRes = await conversation.external(() => deps.configStore.addBlacklistedCompany(text));
    if (addRes.error || !addRes.data) {
      await ctx.reply(`❌ ${addRes.error ?? 'Не удалось добавить компанию в черный список.'}`);
      const blText = await conversation.external(() => buildBlacklistText(deps.configStore));
      const blKb = await conversation.external(() => buildBlacklistKeyboard(deps.configStore));
      await ctx.reply(blText, { parse_mode: 'HTML', reply_markup: blKb });
      return;
    }

    await ctx.reply(`✅ Компания «${escapeHtml(addRes.data.companyName)}» добавлена в черный список!`, {
      parse_mode: 'HTML',
    });
    const blText = await conversation.external(() => buildBlacklistText(deps.configStore));
    const blKb = await conversation.external(() => buildBlacklistKeyboard(deps.configStore));
    await ctx.reply(blText, { parse_mode: 'HTML', reply_markup: blKb });
  };
}

export function createHhLoginConversation(deps: WizardDeps) {
  return async (conversation: BotConversation, ctx: Context): Promise<void> => {
    const hhHybrid = deps.hhHybrid;
    if (!hhHybrid || (!hhHybrid.startHeadlessOtpLogin && !hhHybrid.loginWithCookie)) {
      await ctx.reply('❌ Вход в HH.ru через бота не поддерживается текущей конфигурацией.');
      return;
    }

    const showMainMenu = async () => {
      const mainText = await conversation.external(() => deps.buildMainMenuText());
      const mainKb = await conversation.external(() => deps.buildMainMenuKeyboard());
      await ctx.reply(mainText, { parse_mode: 'HTML', reply_markup: mainKb });
    };

    const methodKb = new InlineKeyboard()
      .text('📱 По коду (Телефон / Email)', 'hh_login:otp').row()
      .text('🍪 Вставить Cookie (hhtoken)', 'hh_login:cookie').row()
      .text('❌ Отмена', 'hh_login:cancel');

    await ctx.reply(
      [
        '🔐 <b>Вход в HH.ru через Telegram</b>',
        '',
        'Выберите способ авторизации (браузер на сервере открывать не нужно):',
        '• <b>По коду</b> — бот запросит код подтверждения HH.ru на телефон или почту.',
        '• <b>Cookie (hhtoken)</b> — мгновенный вход по токену из вашего браузера (если HH.ru запрашивает капчу).',
      ].join('\n'),
      { parse_mode: 'HTML', reply_markup: methodKb }
    );

    const choiceCtx = await conversation.waitForCallbackQuery([
      'hh_login:otp',
      'hh_login:cookie',
      'hh_login:cancel',
    ]);
    await choiceCtx.answerCallbackQuery();
    const choice = choiceCtx.callbackQuery.data;

    if (choice === 'hh_login:cancel') {
      await ctx.reply('Вход в HH.ru отменен.');
      await showMainMenu();
      return;
    }

    if (choice === 'hh_login:cookie') {
      await ctx.reply(
        [
          '🍪 <b>Вход через Cookie (hhtoken)</b>',
          '',
          '1. Откройте <code>hh.ru</code> в вашем браузере (вы должны быть авторизованы).',
          '2. Скопируйте значение cookie <code>hhtoken</code> (DevTools → Application → Cookies → hh.ru → hhtoken) или всю строку <code>Cookie</code> / JSON.',
          '3. Отправьте сюда одним сообщением (бот сразу удалит его из чата).',
          '',
          'Для отмены отправьте <code>-</code>.',
        ].join('\n'),
        { parse_mode: 'HTML' }
      );

      const cookieMsg = await conversation.waitFor('message:text');
      const rawCookie = cookieMsg.message.text.trim();
      await cookieMsg.deleteMessage().catch(() => undefined);

      if (rawCookie === '-' || rawCookie.toLowerCase() === 'cancel') {
        await ctx.reply('Вход по cookie отменен.');
        await showMainMenu();
        return;
      }

      await ctx.reply('⏳ Проверяю сессию HH.ru по переданным cookies...');
      const res = await conversation.external(() => hhHybrid.loginWithCookie!(rawCookie));
      if (res.error || !res.data) {
        await ctx.reply(`❌ Ошибка входа по cookie: ${escapeHtml(res.error ?? 'не удалось подтвердить сессию')}`, {
          parse_mode: 'HTML',
        });
        await showMainMenu();
        return;
      }

      await ctx.reply(
        `✅ <b>Вход в HH.ru выполнен!</b>\nАктивное резюме: <b>${escapeHtml(res.data.hhResumeTitle)}</b>`,
        { parse_mode: 'HTML' }
      );
      await showMainMenu();
      return;
    }

    await ctx.reply(
      '📱 Введите <b>телефон</b> (например, <code>+79991234567</code>) или <b>email</b> от вашего аккаунта HH.ru (или <code>-</code> для отмены):',
      { parse_mode: 'HTML' }
    );

    const credMsg = await conversation.waitFor('message:text');
    const credential = credMsg.message.text.trim();
    await credMsg.deleteMessage().catch(() => undefined);
    if (credential === '-' || credential.toLowerCase() === 'cancel') {
      await ctx.reply('Вход в HH.ru отменен.');
      await showMainMenu();
      return;
    }

    await ctx.reply('⏳ Отправляю запрос кода подтверждения в HH.ru...');
    const startRes = await conversation.external(() => hhHybrid.startHeadlessOtpLogin!(credential));
    if (startRes.error || !startRes.data) {
      if (startRes.error === 'CAPTCHA_REQUIRED') {
        await ctx.reply(
          '🤖 HH.ru запросил проверку на робота при входе.\n\nНажмите <b>🔑 Войти в HH.ru</b> повторно и выберите способ <b>🍪 Вставить Cookie (hhtoken)</b>.',
          { parse_mode: 'HTML' }
        );
      } else {
        await ctx.reply(`❌ ${escapeHtml(startRes.error ?? 'Не удалось запросить код подтверждения')}`, {
          parse_mode: 'HTML',
        });
      }
      await showMainMenu();
      return;
    }

    const channelLabel = startRes.data.method === 'email' ? 'почту' : 'телефон (SMS)';
    await ctx.reply(
      `✉️ Код подтверждения отправлен на ${channelLabel}.\n\nВведите полученный код из HH.ru (или <code>-</code> для отмены):`,
      { parse_mode: 'HTML' }
    );

    const codeMsg = await conversation.waitFor('message:text');
    const otpCode = codeMsg.message.text.trim();
    await codeMsg.deleteMessage().catch(() => undefined);

    if (otpCode === '-' || otpCode.toLowerCase() === 'cancel') {
      await conversation.external(() => hhHybrid.cancelHeadlessOtpLogin?.() ?? Promise.resolve());
      await ctx.reply('Вход в HH.ru отменен.');
      await showMainMenu();
      return;
    }

    await ctx.reply('⏳ Проверяю код и сохраняю сессию HH.ru...');
    const submitRes = await conversation.external(() => hhHybrid.submitHeadlessOtpCode!(otpCode));
    if (submitRes.error || !submitRes.data) {
      await conversation.external(() => hhHybrid.cancelHeadlessOtpLogin?.() ?? Promise.resolve());
      if (submitRes.error === 'CAPTCHA_REQUIRED') {
        await ctx.reply(
          '🤖 HH.ru запросил проверку на робота после ввода кода.\n\nИспользуйте вход через <b>🍪 Cookie (hhtoken)</b>.',
          { parse_mode: 'HTML' }
        );
      } else {
        await ctx.reply(`❌ ${escapeHtml(submitRes.error ?? 'Не удалось подтвердить код HH.ru')}`, {
          parse_mode: 'HTML',
        });
      }
      await showMainMenu();
      return;
    }

    await ctx.reply(
      `✅ <b>Вход в HH.ru выполнен!</b>\nАктивное резюме: <b>${escapeHtml(submitRes.data.hhResumeTitle)}</b>`,
      { parse_mode: 'HTML' }
    );
    await showMainMenu();
  };
}

interface SniperWizardValues {
  readonly experience: string;
  readonly minSalary: string;
  readonly dailyLimit: string;
  readonly hourlyLimit: string;
  readonly workHours: string;
  readonly autoThreshold: string;
  readonly minMatchScore: string;
  readonly maxResponses: string;
}

function readCurrentSniperWizardValues(configStore: IConfigStore): SniperWizardValues {
  const snap = configStore.getSniperConfig?.();
  if (snap && snap.error === null && snap.data) {
    return {
      experience: snap.data.experience,
      minSalary: snap.data.minSalary !== null ? String(snap.data.minSalary) : '',
      dailyLimit: String(snap.data.dailyLimit),
      hourlyLimit: String(snap.data.hourlyLimit),
      workHours: snap.data.workHours,
      autoThreshold: String(snap.data.autoThreshold),
      minMatchScore: String(snap.data.minMatchScore),
      maxResponses: String(snap.data.maxResponses),
    };
  }

  return {
    experience: (configStore.get('SNIPER_EXPERIENCE').data ?? '').trim(),
    minSalary: (configStore.get('SNIPER_MIN_SALARY').data ?? '').trim(),
    dailyLimit: String(configStore.getDailyLimit().data ?? 20),
    hourlyLimit: (configStore.get('SNIPER_HOURLY_LIMIT').data ?? '3').trim() || '3',
    workHours: (configStore.get('SNIPER_WORK_HOURS').data ?? '10-19').trim() || '10-19',
    autoThreshold: (configStore.get('SNIPER_AUTO_THRESHOLD').data ?? '85').trim() || '85',
    minMatchScore: String(configStore.getMinMatchScore().data ?? 70),
    maxResponses: (configStore.get('SNIPER_MAX_RESPONSES').data ?? '800').trim() || '800',
  };
}

function formatSniperExperienceLabel(exp: string): string {
  switch (exp) {
    case 'noExperience':
      return 'нет опыта (noExperience)';
    case 'between1And3':
      return '1–3 года (between1And3)';
    case 'between3And6':
      return '3–6 лет (between3And6)';
    case 'moreThan6':
      return 'более 6 лет (moreThan6)';
    default:
      return 'не задан';
  }
}

function formatSniperWizardConfigSummary(values: SniperWizardValues): string {
  return [
    `• <b>Опыт (SNIPER_EXPERIENCE):</b> <code>${escapeHtml(formatSniperExperienceLabel(values.experience))}</code>`,
    `• <b>Мин. зарплата (SNIPER_MIN_SALARY):</b> ${values.minSalary ? `${escapeHtml(values.minSalary)} ₽` : 'не задана'}`,
    `• <b>Дневной лимит (DAILY_LIMIT):</b> ${escapeHtml(values.dailyLimit)}`,
    `• <b>Лимит в час (SNIPER_HOURLY_LIMIT):</b> ${escapeHtml(values.hourlyLimit)}`,
    `• <b>Рабочие часы (SNIPER_WORK_HOURS):</b> <code>${escapeHtml(values.workHours)}</code>`,
    `• <b>Порог автоотклика (SNIPER_AUTO_THRESHOLD):</b> ${escapeHtml(values.autoThreshold)}/100`,
    `• <b>Мин. порог Fit ИИ (MIN_MATCH_SCORE):</b> ${escapeHtml(values.minMatchScore)}/100`,
    `• <b>Макс. конкуренция откликов (SNIPER_MAX_RESPONSES):</b> ${escapeHtml(values.maxResponses)}`,
  ].join('\n');
}

export function createSniperSettingsConversation(deps: WizardDeps) {
  return async (conversation: BotConversation, ctx: Context): Promise<void> => {
    const showAutomationSettings = async () => {
      const settingsText = await conversation.external(() => deps.buildAutomationSettingsText());
      const settingsKb = await conversation.external(() => deps.buildAutomationSettingsKeyboard());
      await ctx.reply(settingsText, { parse_mode: 'HTML', reply_markup: settingsKb });
    };

    const current = await conversation.external(() => readCurrentSniperWizardValues(deps.configStore));

    const choiceKb = new InlineKeyboard()
      .text('🤖 Извлечь грейд и ЗП из резюме (LLM)', 'sniper_cfg:llm').row()
      .text('✏️ Настроить вручную', 'sniper_cfg:manual').row()
      .text('❌ Отмена', 'sniper_cfg:cancel');

    await ctx.reply(
      [
        '⚙️ <b>Настройка параметров Снайпер-режима</b>',
        '',
        '<b>Текущая конфигурация:</b>',
        formatSniperWizardConfigSummary(current),
        '',
        'Выберите способ настройки:',
      ].join('\n'),
      { parse_mode: 'HTML', reply_markup: choiceKb }
    );

    const choiceCtx = await conversation.waitForCallbackQuery([
      'sniper_cfg:llm',
      'sniper_cfg:manual',
      'sniper_cfg:cancel',
    ]);
    await choiceCtx.answerCallbackQuery();
    const choice = choiceCtx.callbackQuery.data;

    if (choice === 'sniper_cfg:cancel') {
      await ctx.reply('Настройка снайпера отменена.');
      await showAutomationSettings();
      return;
    }

    if (choice === 'sniper_cfg:llm') {
      const profile = await conversation.external(
        () => deps.db.select().from(userProfiles).limit(1).get() ?? null
      );

      if (!profile || !profile.resumeRawText || profile.resumeRawText.trim().length < 10) {
        await ctx.reply(
          '⚠️ Резюме не найдено в базе. Загрузите резюме через /resume или настройте параметры вручную.'
        );
        await showAutomationSettings();
        return;
      }

      if (!deps.llm?.extractProfilePreferences) {
        await ctx.reply('⚠️ Функция LLM-извлечения параметров резюме не поддерживается.');
        await showAutomationSettings();
        return;
      }

      await ctx.reply('⏳ Анализирую резюме через LLM для извлечения грейда и зарплаты...');
      const extracted = await conversation.external(() =>
        deps.llm!.extractProfilePreferences!(profile.resumeRawText)
      );

      if (extracted.error || !extracted.data) {
        await ctx.reply(
          `❌ Не удалось извлечь параметры из резюме: ${escapeHtml(extracted.error ?? 'ошибка LLM')}`,
          { parse_mode: 'HTML' }
        );
        await showAutomationSettings();
        return;
      }

      const expPreview = extracted.data.experience
        ? formatSniperExperienceLabel(extracted.data.experience)
        : 'не определён';
      const salPreview =
        extracted.data.minSalary !== null ? `${extracted.data.minSalary} ₽` : 'не указана';

      const confirmKb = new InlineKeyboard()
        .text('✅ Применить', 'sniper_cfg:llm_apply')
        .text('✏️ Ввести вручную', 'sniper_cfg:llm_manual')
        .row()
        .text('❌ Отмена', 'sniper_cfg:llm_cancel');

      await ctx.reply(
        [
          '🤖 <b>Результат анализа резюме (LLM):</b>',
          '',
          `• <b>Опыт:</b> <code>${escapeHtml(expPreview)}</code>`,
          `• <b>Мин. зарплата:</b> <b>${escapeHtml(salPreview)}</b>`,
          `• <b>Обоснование:</b> <i>${escapeHtml(extracted.data.reasoning)}</i>`,
          '',
          'Применить эти настройки?',
        ].join('\n'),
        { parse_mode: 'HTML', reply_markup: confirmKb }
      );

      const confirmCtx = await conversation.waitForCallbackQuery([
        'sniper_cfg:llm_apply',
        'sniper_cfg:llm_manual',
        'sniper_cfg:llm_cancel',
      ]);
      await confirmCtx.answerCallbackQuery();
      const confirmAction = confirmCtx.callbackQuery.data;

      if (confirmAction === 'sniper_cfg:llm_cancel') {
        await ctx.reply('Изменения из LLM не применены.');
        await showAutomationSettings();
        return;
      }

      if (confirmAction === 'sniper_cfg:llm_apply') {
        const saveOutcome = await conversation.external(() => {
          const errors: string[] = [];
          if (extracted.data!.experience !== null) {
            const expRes = deps.configStore.set('SNIPER_EXPERIENCE', extracted.data!.experience);
            if (expRes.error) errors.push(expRes.error);
          }
          if (extracted.data!.minSalary !== null) {
            const salRes = deps.configStore.set(
              'SNIPER_MIN_SALARY',
              String(extracted.data!.minSalary)
            );
            if (salRes.error) errors.push(salRes.error);
          }
          return {
            errors,
            updated: readCurrentSniperWizardValues(deps.configStore),
          };
        });

        if (saveOutcome.errors.length > 0) {
          await ctx.reply(`❌ Ошибка сохранения: ${escapeHtml(saveOutcome.errors.join('; '))}`, {
            parse_mode: 'HTML',
          });
        } else {
          await ctx.reply(
            [
              '✅ <b>Настройки из резюме применены!</b>',
              '',
              formatSniperWizardConfigSummary(saveOutcome.updated),
            ].join('\n'),
            { parse_mode: 'HTML' }
          );
        }
        await showAutomationSettings();
        return;
      }
      // sniper_cfg:llm_manual falls through into manual step-by-step configuration
    }

    const promptAndSaveStep = async (opts: {
      readonly promptHtml: string;
      readonly settingKey:
        | 'SNIPER_EXPERIENCE'
        | 'SNIPER_MIN_SALARY'
        | 'DAILY_LIMIT'
        | 'SNIPER_HOURLY_LIMIT'
        | 'SNIPER_WORK_HOURS'
        | 'SNIPER_AUTO_THRESHOLD'
        | 'MIN_MATCH_SCORE'
        | 'SNIPER_MAX_RESPONSES';
      readonly clearTokens?: ReadonlyArray<string>;
      readonly onSaved?: (savedValue: string) => Promise<void>;
    }): Promise<'saved' | 'kept' | 'aborted'> => {
      await ctx.reply(opts.promptHtml, { parse_mode: 'HTML' });

      while (true) {
        const msg = await conversation.waitFor('message:text');
        const raw = msg.message.text.trim();

        if (raw.toLowerCase() === 'cancel' || raw.toLowerCase() === 'отмена') {
          return 'aborted';
        }
        if (raw === '=' || raw === '-') {
          return 'kept';
        }

        const valueToSet =
          opts.clearTokens && opts.clearTokens.includes(raw.toLowerCase()) ? '' : raw;

        const saveRes = await conversation.external(async () => {
          const res = deps.configStore.set(opts.settingKey, valueToSet);
          if (!res.error && res.data !== null && opts.onSaved) {
            await opts.onSaved(res.data);
          }
          return res;
        });

        if (!saveRes.error && saveRes.data !== null) {
          return 'saved';
        }

        await ctx.reply(
          `❌ ${escapeHtml(saveRes.error ?? 'Некорректное значение.')}\nПопробуйте снова, отправьте <code>=</code> (или <code>-</code>), чтобы оставить текущее, или <code>cancel</code> для выхода:`,
          { parse_mode: 'HTML' }
        );
      }
    };

    const steps: Array<Parameters<typeof promptAndSaveStep>[0]> = [
      {
        settingKey: 'SNIPER_EXPERIENCE',
        clearTokens: ['clear', 'сброс'],
        promptHtml:
          `1/8. <b>Категория опыта (SNIPER_EXPERIENCE)</b>\nТекущее: <code>${escapeHtml(formatSniperExperienceLabel(current.experience))}</code>\n\n` +
          'Введите одно из: <code>noExperience</code>, <code>between1And3</code>, <code>between3And6</code>, <code>moreThan6</code>, ' +
          '<code>clear</code> (сбросить) или <code>=</code> / <code>-</code> (оставить текущее):',
      },
      {
        settingKey: 'SNIPER_MIN_SALARY',
        clearTokens: ['0', 'clear', 'сброс'],
        promptHtml:
          `2/8. <b>Минимальная зарплата в ₽ (SNIPER_MIN_SALARY)</b>\nТекущее: <b>${current.minSalary ? escapeHtml(current.minSalary) : 'не задана'}</b>\n\n` +
          'Введите число (например <code>250000</code>), <code>0</code> / <code>clear</code> (убрать порог) или <code>=</code> / <code>-</code> (оставить текущее):',
      },
      {
        settingKey: 'DAILY_LIMIT',
        promptHtml:
          `3/8. <b>Дневной лимит откликов (DAILY_LIMIT, 1..100)</b>\nТекущее: <b>${escapeHtml(current.dailyLimit)}</b>\n\n` +
          'Введите число от <code>1</code> до <code>100</code> (по умолчанию <code>20</code>) или <code>=</code> / <code>-</code> (оставить текущее):',
        onSaved: async (savedVal) => {
          const numeric = Number.parseInt(savedVal, 10);
          if (Number.isFinite(numeric) && deps.onDailyLimitUpdated) {
            await deps.onDailyLimitUpdated(numeric);
          }
        },
      },
      {
        settingKey: 'SNIPER_HOURLY_LIMIT',
        promptHtml:
          `4/8. <b>Почасовой лимит откликов (SNIPER_HOURLY_LIMIT, 1..20)</b>\nТекущее: <b>${escapeHtml(current.hourlyLimit)}</b>\n\n` +
          'Введите число от <code>1</code> до <code>20</code> (по умолчанию <code>3</code>) или <code>=</code> / <code>-</code> (оставить текущее):',
      },
      {
        settingKey: 'SNIPER_WORK_HOURS',
        promptHtml:
          `5/8. <b>Рабочее окно откликов (SNIPER_WORK_HOURS)</b>\nТекущее: <code>${escapeHtml(current.workHours)}</code>\n\n` +
          'Введите диапазон часов в формате <code>HH-HH</code> (например <code>10-19</code>) или <code>=</code> / <code>-</code> (оставить текущее):',
      },
      {
        settingKey: 'SNIPER_AUTO_THRESHOLD',
        promptHtml:
          `6/8. <b>Порог авто-постановки в очередь без одобрения (SNIPER_AUTO_THRESHOLD, 0..100)</b>\nТекущее: <b>${escapeHtml(current.autoThreshold)}</b>\n\n` +
          'Введите число от <code>0</code> до <code>100</code> (по умолчанию <code>85</code>) или <code>=</code> / <code>-</code> (оставить текущее):',
      },
      {
        settingKey: 'MIN_MATCH_SCORE',
        promptHtml:
          `7/8. <b>Минимальный порог Fit ИИ (MIN_MATCH_SCORE, 0..100)</b>\nТекущее: <b>${escapeHtml(current.minMatchScore)}</b>\n\n` +
          'Введите число от <code>0</code> до <code>100</code> (по умолчанию <code>70</code>) или <code>=</code> / <code>-</code> (оставить текущее):',
      },
      {
        settingKey: 'SNIPER_MAX_RESPONSES',
        promptHtml:
          `8/8. <b>Максимум откликов на вакансию (SNIPER_MAX_RESPONSES, 10..10000)</b>\nТекущее: <b>${escapeHtml(current.maxResponses)}</b>\n\n` +
          'Введите число от <code>10</code> до <code>10000</code> (по умолчанию <code>800</code>) или <code>=</code> / <code>-</code> (оставить текущее):',
      },
    ];

    for (const step of steps) {
      const outcome = await promptAndSaveStep(step);
      if (outcome === 'aborted') {
        await ctx.reply('Настройка снайпера прервана.');
        await showAutomationSettings();
        return;
      }
    }

    const updated = await conversation.external(() => readCurrentSniperWizardValues(deps.configStore));
    await ctx.reply(
      [
        '✅ <b>Настройки Снайпер-режима сохранены!</b>',
        '',
        formatSniperWizardConfigSummary(updated),
      ].join('\n'),
      { parse_mode: 'HTML' }
    );
    await showAutomationSettings();
  };
}

// SECURITY (R5): Keep @grammyjs/conversations strictly on in-memory storage.
// Never switch conversations() to persistent disk/DB storage without scrubbing
// cookie (hhtoken), phone/email credential, and OTP code updates from replay state.
export function registerWizardConversations(bot: Bot<BotContext>, deps: WizardDeps): void {
  bot.use(createConversation(createHhLoginConversation(deps), { id: 'hhLoginWizard' }));
  bot.use(createConversation(createUploadResumeConversation(deps), { id: 'uploadResumeWizard' }));
  bot.use(createConversation(createSearchFiltersConversation(deps), { id: 'searchFiltersWizard' }));
  bot.use(createConversation(createDailyLimitConversation(deps), { id: 'dailyLimitWizard' }));
  bot.use(createConversation(createLlmBaseUrlConversation(deps), { id: 'llmBaseUrlWizard' }));
  bot.use(createConversation(createLlmModelManualConversation(deps), { id: 'llmModelManualWizard' }));
  bot.use(createConversation(createMinMatchScoreConversation(deps), { id: 'minMatchScoreWizard' }));
  bot.use(createConversation(createAddBlacklistCompanyConversation(deps), { id: 'addBlacklistWizard' }));
  bot.use(createConversation(createSniperSettingsConversation(deps), { id: 'sniperSettingsWizard' }));
}
