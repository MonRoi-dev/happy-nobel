export {
  BOT_MENU_COMMANDS,
  buildApprovalCardKeyboard,
  buildApprovalCardText,
  buildAutomationSettingsKeyboard,
  buildAutomationSettingsText,
  buildBlacklistKeyboard,
  buildBlacklistText,
  escapeHtml,
  extractPdfResumeText,
  formatAdminIncomingLog,
  formatBytes,
  handleApprovalAction,
  parseAndClampDailyLimit,
  parseAndClampMinMatchScore,
  registerApprovalHandlers,
  registerBlacklistHandlers,
  TelegramBotService,
  type AdminMessageOptions,
  type ApprovalHandlerDeps,
  type BotContext,
  type BotConversation,
  type DailyLimitParseResult,
  type ITelegramBotService,
  type TelegramBotHooks,
  type WizardDeps,
} from './telegram.service.ts';

export {
  buildRecentErrorsReportText,
  buildUnreadDraftKeyboard,
  buildUnreadDraftPreviewText,
  buildUnreadInitialKeyboard,
  buildUnreadNotificationText,
  buildUnreadSentKeyboard,
  buildUnreadSentText,
  handleAiReplyCallback,
  registerMessagingHandlers,
  syncUnreadMessagesCore,
  type MessagingHandlerDeps,
  type SyncUnreadMessagesDeps,
  type UnreadNotificationRecordLike,
} from './telegram-messaging.handler.ts';

export {
  buildCaptchaAlertCaption,
  buildCaptchaAlertKeyboard,
  handleCaptchaReloadCallback,
  handleCaptchaResolvedCallback,
  handleCaptchaTextReply,
  registerCaptchaHandlers,
  sendCaptchaAlertToAdmin,
} from './telegram-captcha.handler.ts';

export {
  STATUS_PAGE_SIZE,
  buildCompactStatusKeyboard,
  buildCompactStatusText,
  formatStatusIcon,
  queryCompactStatusReport,
  registerStatusHandlers,
  type BotOperationalState,
  type CompactStatusReportData,
  type CompactStatusTotals,
  type StatusHandlerDeps,
} from './telegram-status.handler.ts';

export {
  MANUAL_QUEUE_PAGE_SIZE,
  buildManualQueueDetailView,
  buildManualQueueListView,
  countManualQueueRecords,
  handleManualQueueAction,
  queryManualQueuePage,
  registerManualQueueHandlers,
  type ManualQueueHandlerDeps,
  type ManualQueueKind,
  type ManualQueuePageData,
} from './telegram-manual-queues.handler.ts';

export {
  buildFiltersManagerKeyboard,
  buildFiltersManagerText,
  buildSniperApprovalKeyboard,
  buildSniperDashboardKeyboard,
  buildWeeklySniperReportKeyboard,
  formatSniperApprovalCard,
  formatSniperDashboardText,
  formatWeeklySniperReport,
  handleFiltersCallback,
  handleSniperCallback,
  registerSniperAndFiltersHandlers,
  type SniperCallbackResult,
  type SniperHandlerDeps,
} from './telegram-sniper.handler.ts';

export {
  SEARCH_SCHEDULES,
  SearchAreaIdSchema,
  SearchExcludedWordsSchema,
  SearchQueryTextSchema,
  SearchSalarySchema,
  SearchScheduleSchema,
  createSearchFiltersConversation,
  createSniperSettingsConversation,
  validateSearchFilterInputs,
  type SearchFilterRawInputs,
  type SearchSchedule,
  type ValidatedSearchFilterInputs,
} from './telegram-wizards.ts';


