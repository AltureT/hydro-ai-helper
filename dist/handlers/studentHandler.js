"use strict";
/**
 * 学生端对话 Handler
 * 处理学生的 AI 对话请求
 */
Object.defineProperty(exports, "__esModule", { value: true });
exports.ProblemStatusHandlerPriv = exports.ProblemStatusHandler = exports.SafetyAppealHandlerPriv = exports.SafetyAppealHandler = exports.ChatHandlerPriv = exports.ChatHandler = void 0;
exports.parseExtraJailbreakPatterns = parseExtraJailbreakPatterns;
const hydrooj_1 = require("hydrooj");
const judgeInfoService_1 = require("../services/judgeInfoService");
const openaiClient_1 = require("../services/openaiClient");
const promptService_1 = require("../services/promptService");
const limits_1 = require("../constants/limits");
const rateLimitHelper_1 = require("../lib/rateLimitHelper");
const csrfHelper_1 = require("../lib/csrfHelper");
const effectivenessService_1 = require("../services/effectivenessService");
const safetyPenaltyService_1 = require("../services/safetyPenaltyService");
const outputSafetyService_1 = require("../services/outputSafetyService");
const safeOutputStream_1 = require("../services/safeOutputStream");
const topicGuardService_1 = require("../services/topicGuardService");
const mongo_1 = require("../utils/mongo");
const domainHelper_1 = require("../utils/domainHelper");
const i18nHelper_1 = require("../utils/i18nHelper");
const problemStatement_1 = require("../utils/problemStatement");
const budgetService_1 = require("../services/budgetService");
const sseHelper_1 = require("../lib/sseHelper");
const hydroGroupService_1 = require("../services/hydroGroupService");
const configSections_1 = require("../models/configSections");
function extractContestIdFromReferer(referer) {
    if (typeof referer !== 'string')
        return undefined;
    const trimmed = referer.trim();
    if (!trimmed)
        return undefined;
    try {
        // Referer header is usually absolute; provide a base URL for relative fallbacks.
        const u = trimmed.startsWith('http://') || trimmed.startsWith('https://')
            ? new URL(trimmed)
            : new URL(trimmed, 'http://localhost');
        return u.searchParams.get('tid') || undefined;
    }
    catch {
        return undefined;
    }
}
/**
 * ChatHandler - 处理学生的 AI 对话请求
 * POST /ai-helper/chat
 */
class ChatHandler extends hydrooj_1.Handler {
    constructor() {
        super(...arguments);
        /** 本次请求的次数预占：成功回复后确认，其余情况在 post() 结束时退还 */
        this.quotaReservation = null;
    }
    async post() {
        try {
            if ((0, csrfHelper_1.rejectIfCsrfInvalid)(this))
                return;
            const prepared = await this.prepareChat();
            if (!prepared)
                return; // Early exit (response already set)
            // 功能级用量计数（随心跳上报遥测平台，用于统计对话次数）
            this.ctx.get('featureStatsModel')?.recordAttempt('student_chat').catch(() => { });
            if (this.isStreamRequested()) {
                await this.handleStreamResponse(prepared);
            }
            else {
                await this.handleJsonResponse(prepared);
            }
        }
        catch (err) {
            console.error('[AI Helper] ChatHandler error:', err);
            this.response.status = 500;
            this.response.body = { error: this.translate('ai_helper_err_internal') };
            this.response.type = 'application/json';
        }
        finally {
            // 输入校验失败、安全拦截、偏题固定回复、模型调用失败等：预占都未确认，在此退还
            await this.releaseQuota();
        }
    }
    getQuotaService() {
        const service = this.ctx.get('quotaService');
        return service && typeof service.reserve === 'function' ? service : undefined;
    }
    /**
     * 预占一次每日次数。返回 true 表示已拒绝（响应已写入）。
     * 发生在创建会话、保存消息之前，被拒请求不留下数据；数据库异常时放行。
     */
    async reserveQuota(userId, aiConfig) {
        const quotaService = this.getQuotaService();
        if (!quotaService)
            return false;
        try {
            const result = await quotaService.reserve(userId, aiConfig);
            if ('reservation' in result) {
                this.quotaReservation = result.reservation;
                return false;
            }
            if (result.code === 'AI_DISABLED_BY_ADMIN') {
                this.response.status = 403;
                this.response.body = {
                    error: this.translate('ai_helper_err_ai_disabled_by_admin'),
                    code: 'AI_DISABLED_BY_ADMIN',
                    category: 'quota',
                    retryable: false,
                };
            }
            else {
                this.response.status = 429;
                this.response.body = {
                    error: (0, i18nHelper_1.translateWithParams)(this, 'ai_helper_err_quota_exhausted', result.used, result.limit),
                    code: 'QUOTA_EXHAUSTED',
                    category: 'quota',
                    retryable: false,
                    quota: {
                        limit: result.limit,
                        used: result.used,
                        remaining: 0,
                        resetAt: result.resetAt.toISOString(),
                    },
                };
            }
            this.response.type = 'application/json';
            return true;
        }
        catch (err) {
            console.warn('[ChatHandler] 次数预占失败，放行请求:', err instanceof Error ? err.message : err);
            return false;
        }
    }
    /** 拿到 AI 回复后确认计次，返回最新用量；失败不影响已生成的回复 */
    async confirmQuota() {
        const quotaService = this.getQuotaService();
        if (!quotaService || !this.quotaReservation)
            return undefined;
        try {
            return (await quotaService.confirm(this.quotaReservation)) || undefined;
        }
        catch (err) {
            console.error('[ChatHandler] 次数确认失败:', err instanceof Error ? err.message : err);
            return undefined;
        }
    }
    async releaseQuota() {
        const reservation = this.quotaReservation;
        this.quotaReservation = null;
        const quotaService = this.getQuotaService();
        if (!quotaService || !reservation)
            return;
        try {
            await quotaService.release(reservation);
        }
        catch (err) {
            console.warn('[ChatHandler] 次数退还失败（预占将自动过期）:', err instanceof Error ? err.message : err);
        }
    }
    /** 高置信度违规扣信誉（跨域生效）；信誉服务不可用或写入失败时只记录日志 */
    async recordCreditDeduction(userId, category, safetyLogId, domainId, conversationId) {
        const creditService = this.ctx.get('creditService');
        if (!creditService || typeof creditService.recordRealtimeDeduction !== 'function')
            return;
        try {
            await creditService.recordRealtimeDeduction({
                uid: userId,
                category,
                safetyLogId,
                domainId,
                ...(conversationId ? { conversationId: typeof conversationId === 'string' ? new mongo_1.ObjectId(conversationId) : conversationId } : {}),
            });
        }
        catch (err) {
            console.error('[ChatHandler] 信誉扣分失败:', err instanceof Error ? err.message : err);
        }
    }
    /**
     * 偏题违规（第 2 次起）：写安全记录（类别 off_topic、高置信度、来源 topic_guard、只拦截不冷却）并扣信誉。
     * 记录失败时回滚计数，避免下一次被误判为“又一次偏题”。
     */
    async recordOffTopicViolation(params) {
        const { jailbreakLogModel, domainId, userId, conversationId, penaltyCounterId, penaltyEventId } = params;
        let logId;
        try {
            logId = await new effectivenessService_1.EffectivenessService(this.ctx).logJailbreakAttempt({
                domainId,
                userId,
                conversationId,
                problemId: params.problemId,
                questionType: params.questionType,
                matchedPattern: `off_topic:${params.matchedKeyword}`,
                matchedText: params.userThinking.substring(0, 120),
                category: 'off_topic',
                confidence: 'high',
                detectionSource: 'topic_guard',
                actionTaken: 'blocked',
                penaltyCounterId,
                penaltyEventId,
            });
        }
        catch (err) {
            console.error('[ChatHandler] 记录偏题违规失败', err);
        }
        if (!logId) {
            if (penaltyCounterId && penaltyEventId) {
                await jailbreakLogModel.rollbackPenaltySequence(penaltyCounterId, penaltyEventId).catch((err) => {
                    console.error('[ChatHandler] 回滚偏题计数失败', err);
                });
            }
            return undefined;
        }
        await this.recordCreditDeduction(userId, 'off_topic', logId, domainId, conversationId);
        return logId.toHexString();
    }
    async rejectSafetyViolation(params) {
        const { validation, jailbreakLogModel, domainId, userId, conversationId, problemId, questionType, fallbackMatchedText, } = params;
        let actionTaken = 'blocked';
        let blockedUntil;
        let retryAfterSeconds;
        let penaltyCounterId;
        let penaltyEventId;
        let safetyProgress;
        if (validation.category) {
            try {
                const sequence = await jailbreakLogModel.nextPenaltySequence(userId, validation.category);
                penaltyCounterId = sequence.counterId;
                penaltyEventId = sequence.eventId;
                const penalty = (0, safetyPenaltyService_1.decideSafetyPenaltyFromCount)(validation.category, sequence.currentCount);
                actionTaken = penalty.action;
                blockedUntil = penalty.blockedUntil;
                retryAfterSeconds = penalty.retryAfterSeconds;
                safetyProgress = {
                    currentCount: penalty.currentCount,
                    threshold: penalty.threshold,
                    remainingBeforeCooldown: penalty.remainingBeforeCooldown,
                    windowSeconds: penalty.windowSeconds,
                };
            }
            catch (penaltyErr) {
                console.warn('[ChatHandler] 原子安全计数失败，回退到日志计数:', penaltyErr);
                try {
                    const penalty = await (0, safetyPenaltyService_1.decideSafetyPenalty)(jailbreakLogModel, userId, validation.category);
                    actionTaken = penalty.action;
                    blockedUntil = penalty.blockedUntil;
                    retryAfterSeconds = penalty.retryAfterSeconds;
                    safetyProgress = {
                        currentCount: penalty.currentCount,
                        threshold: penalty.threshold,
                        remainingBeforeCooldown: penalty.remainingBeforeCooldown,
                        windowSeconds: penalty.windowSeconds,
                    };
                }
                catch (fallbackErr) {
                    console.warn('[ChatHandler] 安全处置计算失败，仅拦截当前请求:', fallbackErr);
                }
            }
        }
        // 置信度（FR-028a）：由规则风险分决定；索要答案达到冷却阈值的那一次记为高
        let confidence = validation.confidence;
        if (validation.category === 'answer_seeking' && actionTaken !== 'blocked')
            confidence = 'high';
        let safetyEventId;
        try {
            const effectivenessService = new effectivenessService_1.EffectivenessService(this.ctx);
            const logId = await effectivenessService.logJailbreakAttempt({
                domainId,
                userId,
                conversationId,
                problemId,
                questionType,
                matchedPattern: validation.matchedPattern,
                matchedText: validation.matchedText || fallbackMatchedText.substring(0, 120),
                category: validation.category,
                confidence,
                riskScore: validation.riskScore,
                detectionSource: validation.detectionSource,
                actionTaken,
                blockedUntil,
                penaltyCounterId,
                penaltyEventId,
            });
            safetyEventId = logId?.toHexString();
            // 只有高置信度违规扣信誉（FR-028）；扣分失败不影响拦截
            if (logId && confidence === 'high' && validation.category) {
                await this.recordCreditDeduction(userId, validation.category, logId, domainId, conversationId);
            }
            if (!logId && penaltyCounterId && penaltyEventId) {
                const counterToRollback = penaltyCounterId;
                const eventToRollback = penaltyEventId;
                penaltyCounterId = undefined;
                penaltyEventId = undefined;
                await jailbreakLogModel.rollbackPenaltySequence(counterToRollback, eventToRollback);
            }
        }
        catch (logErr) {
            console.error('[ChatHandler] 记录越狱日志失败', logErr);
            if (penaltyCounterId && penaltyEventId) {
                try {
                    await jailbreakLogModel.rollbackPenaltySequence(penaltyCounterId, penaltyEventId);
                }
                catch (rollbackErr) {
                    console.error('[ChatHandler] 回滚安全计数失败', rollbackErr);
                }
            }
        }
        const isCooldown = Boolean(retryAfterSeconds);
        this.response.status = isCooldown ? 429 : 422;
        this.response.body = {
            error: isCooldown
                ? (0, i18nHelper_1.translateWithParams)(this, 'ai_helper_err_safety_cooldown', retryAfterSeconds)
                : validation.errorKey
                    ? (0, i18nHelper_1.translateWithParams)(this, validation.errorKey, ...(validation.errorParams || []))
                    : (validation.error || this.translate('ai_helper_err_input_validation_failed')),
            code: isCooldown ? 'SAFETY_COOLDOWN' : 'SAFETY_POLICY_VIOLATION',
            category: validation.category || 'input_validation',
            retryable: isCooldown,
            ...(retryAfterSeconds ? { retryAfterSeconds } : {}),
            ...(safetyEventId ? { safetyEventId, appealAllowed: true } : {}),
            ...(safetyProgress ? { safetyProgress } : {}),
        };
        this.response.type = 'application/json';
    }
    isStreamRequested() {
        const body = this.request.body;
        if (body.stream === true)
            return true;
        const accept = this.request.headers?.accept || '';
        return accept.includes('text/event-stream');
    }
    async prepareChat() {
        // 获取当前用户 ID（尽早获取，用于频率限制检查）
        const userId = this.user._id;
        // 获取当前域 ID（用于域隔离）
        const domainId = (0, domainHelper_1.getDomainId)(this);
        // 比赛模式校验：仅在比赛进行中禁用
        // 优先使用请求体传入的 contestId，缺失时回退到 referer 中的 tid，降低绕过空间
        const { contestId: requestContestId } = this.request.body;
        const refererContestId = extractContestIdFromReferer(this.request.headers?.referer);
        const effectiveContestId = [requestContestId, refererContestId].find((id) => !!id && mongo_1.ObjectId.isValid(id));
        if (effectiveContestId) {
            try {
                const tdoc = await hydrooj_1.ContestModel.get(domainId, new mongo_1.ObjectId(effectiveContestId));
                if (tdoc && tdoc.rule !== 'homework' && hydrooj_1.ContestModel.isOngoing(tdoc)) {
                    this.response.status = 403;
                    this.response.body = {
                        error: this.translate('ai_helper_err_contest_restricted'),
                        code: 'CONTEST_MODE_RESTRICTED'
                    };
                    this.response.type = 'application/json';
                    return null;
                }
            }
            catch (err) {
                console.warn('[ChatHandler] 比赛校验失败:', err);
                this.response.status = 503;
                this.response.body = { error: this.translate('ai_helper_err_contest_check_failed'), code: 'CONTEST_CHECK_FAILED' };
                this.response.type = 'application/json';
                return null;
            }
        }
        // 获取 AI 配置（用于频率限制和其他设置）
        const aiConfigModel = this.ctx.get('aiConfigModel');
        const aiConfig = await aiConfigModel.getConfig();
        // 频率限制检查（在任何 AI 请求调用之前执行）
        // 使用 HydroOJ 内置 limitRate (opcount)，fail-closed 策略
        const rateLimitPerMinute = aiConfig?.rateLimitPerMinute ?? 5;
        if (rateLimitPerMinute > 0) {
            // 主限流：N 次/60秒
            if (await (0, rateLimitHelper_1.applyRateLimit)(this, {
                op: 'ai_chat', periodSecs: 60, maxOps: rateLimitPerMinute,
                errorMessage: 'ai_helper_err_chat_rate_limited',
            }))
                return null;
            // 突发限流：防止固定窗口边界攻击
            const burstMax = Math.max(1, Math.ceil(rateLimitPerMinute / 3));
            if (await (0, rateLimitHelper_1.applyRateLimit)(this, {
                op: 'ai_chat_burst', periodSecs: 10, maxOps: burstMax,
                errorMessage: 'ai_helper_err_chat_rate_limited',
            }))
                return null;
        }
        // 预算控制检查（在 AI 调用之前执行）
        let budgetWarning;
        try {
            const tokenUsageModel = this.ctx.get('tokenUsageModel');
            if (aiConfig?.budgetConfig) {
                const budgetService = new budgetService_1.BudgetService(tokenUsageModel);
                const budgetCheck = await budgetService.checkBudget(domainId, userId, aiConfig.budgetConfig);
                if (!budgetCheck.allowed) {
                    this.response.status = 429;
                    this.response.body = {
                        error: budgetCheck.reasonKey
                            ? (0, i18nHelper_1.translateWithParams)(this, budgetCheck.reasonKey, ...(budgetCheck.reasonParams || []))
                            : this.translate('ai_helper_err_budget_exceeded'),
                        code: 'BUDGET_EXCEEDED'
                    };
                    this.response.type = 'application/json';
                    return null;
                }
                if (budgetCheck.warningKey) {
                    budgetWarning = (0, i18nHelper_1.translateWithParams)(this, budgetCheck.warningKey, ...(budgetCheck.warningParams || []));
                }
                else if (budgetCheck.warning) {
                    budgetWarning = budgetCheck.warning;
                }
            }
        }
        catch (err) {
            console.error('[ChatHandler] Budget check failed:', err);
            const budget = aiConfig?.budgetConfig;
            if (budget && (budget.dailyTokenLimitPerUser > 0
                || budget.dailyTokenLimitPerDomain > 0 || budget.monthlyTokenLimitPerDomain > 0)) {
                this.response.status = 503;
                this.response.body = {
                    error: this.translate('ai_helper_err_internal'),
                    code: 'BUDGET_CHECK_UNAVAILABLE',
                };
                this.response.type = 'application/json';
                return null;
            }
        }
        // 获取数据库模型实例
        const conversationModel = this.ctx.get('conversationModel');
        const messageModel = this.ctx.get('messageModel');
        const jailbreakLogModel = this.ctx.get('jailbreakLogModel');
        // 渐进式冷却仅限制 AI 对话；数据库不可用时保持主流程可用。
        try {
            const activeCooldown = await jailbreakLogModel.findActiveCooldown(userId);
            if (activeCooldown?.blockedUntil) {
                const retryAfterSeconds = Math.max(1, Math.ceil((activeCooldown.blockedUntil.getTime() - Date.now()) / 1000));
                this.response.status = 429;
                this.response.body = {
                    error: (0, i18nHelper_1.translateWithParams)(this, 'ai_helper_err_safety_cooldown', retryAfterSeconds),
                    code: 'SAFETY_COOLDOWN',
                    category: 'safety',
                    retryable: true,
                    retryAfterSeconds,
                    safetyEventId: activeCooldown._id.toHexString(),
                    appealAllowed: activeCooldown.reviewStatus !== 'confirmed',
                    // 冷却按用户跨域生效：记录可能来自其他域，复核时按该域查看（plan R12）
                    ...(activeCooldown.domainId ? { domainId: activeCooldown.domainId } : {}),
                };
                this.response.type = 'application/json';
                return null;
            }
        }
        catch (err) {
            console.warn('[ChatHandler] 安全冷却检查失败，放行请求:', err);
        }
        // 每日次数：预占一次（比赛模式、频率限制、预算、冷却之后；创建会话之前）
        if (await this.reserveQuota(userId, aiConfig))
            return null;
        // 从请求体获取参数
        const { problemId, problemTitle, problemContent: _problemContent, questionType, userThinking, includeCode, code, conversationId, clarifyContext } = this.request.body;
        // 验证问题类型
        const validQuestionTypes = ['understand', 'think', 'debug', 'clarify', 'optimize'];
        if (!validQuestionTypes.includes(questionType)) {
            throw new Error(this.translate('ai_helper_err_invalid_question_type'));
        }
        // Clarify 预校验：先拒绝无效请求，避免创建空会话
        const normalizeText = (text) => text.replace(/\s+/g, ' ').trim();
        let clarifySourceAiMessageId = '';
        let clarifySelectedTextRaw = '';
        let clarifySelectedTextNorm = '';
        if (questionType === 'clarify') {
            clarifySourceAiMessageId = clarifyContext?.sourceAiMessageId ?? '';
            clarifySelectedTextRaw = clarifyContext?.selectedText ?? '';
            clarifySelectedTextNorm = normalizeText(clarifySelectedTextRaw);
            if (!conversationId) {
                this.response.status = 400;
                this.response.body = {
                    error: this.translate('ai_helper_err_clarify_needs_conversation'),
                    code: 'CLARIFY_ANCHOR_INVALID'
                };
                this.response.type = 'application/json';
                return null;
            }
            if (!clarifySourceAiMessageId || !clarifySelectedTextNorm) {
                this.response.status = 400;
                this.response.body = {
                    error: this.translate('ai_helper_err_clarify_needs_selection'),
                    code: 'CLARIFY_ANCHOR_INVALID'
                };
                this.response.type = 'application/json';
                return null;
            }
            if (!mongo_1.ObjectId.isValid(clarifySourceAiMessageId)) {
                this.response.status = 400;
                this.response.body = {
                    error: this.translate('ai_helper_err_invalid_message_source'),
                    code: 'CLARIFY_ANCHOR_INVALID'
                };
                this.response.type = 'application/json';
                return null;
            }
        }
        // 服务端授权校验:optimize 类型需要用户已 AC 该题
        // 防止用户绕过前端直接发送 optimize 请求
        if (questionType === 'optimize') {
            // 先获取题目文档,获取数字类型的 docId(RecordDoc.pid 是 number 类型)
            const pdoc = await hydrooj_1.ProblemModel.get(domainId, problemId, ['docId']);
            if (!pdoc) {
                this.response.status = 404;
                this.response.body = { error: this.translate('ai_helper_err_problem_not_found'), code: 'PROBLEM_NOT_FOUND' };
                this.response.type = 'application/json';
                return null;
            }
            // 性能优化:使用 findOne 直接检查 AC 记录存在性(无需排序)
            const dbStart = Date.now();
            const acRecord = await hydrooj_1.db.collection('record').findOne({
                domainId,
                uid: userId,
                pid: pdoc.docId,
                status: hydrooj_1.STATUS.STATUS_ACCEPTED
            }, { projection: { _id: 1 } });
            console.log(`[Perf] AC Check: ${Date.now() - dbStart}ms`);
            if (!acRecord) {
                this.response.status = 403;
                this.response.body = {
                    error: this.translate('ai_helper_err_optimize_requires_ac'),
                    code: 'OPTIMIZE_REQUIRES_AC'
                };
                this.response.type = 'application/json';
                return null;
            }
        }
        // 初始化服务
        const promptService = new promptService_1.PromptService();
        // 代码处理逻辑
        let processedCode;
        let codeWarning;
        if (includeCode && code) {
            // 检查代码长度,超过 5000 字符则截断
            if (code.length > limits_1.PROMPT_LIMITS.MAX_CODE_LENGTH) {
                processedCode = code.substring(0, limits_1.PROMPT_LIMITS.MAX_CODE_LENGTH);
                codeWarning = (0, i18nHelper_1.translateWithParams)(this, 'ai_helper_err_code_truncated', limits_1.PROMPT_LIMITS.MAX_CODE_LENGTH);
            }
            else {
                processedCode = code;
            }
        }
        else {
            // includeCode=false 时忽略代码字段
            processedCode = undefined;
        }
        const customSystemPromptTemplate = aiConfig?.systemPromptTemplate?.trim() || undefined;
        const extraJailbreakPatterns = parseExtraJailbreakPatterns(aiConfig?.extraJailbreakPatternsText);
        // 从服务端获取可信的题目内容（用于白名单和 System Prompt）
        // 安全考虑：不使用客户端传入的 problemContent 作为白名单，避免被利用绕过越狱检测
        let trustedProblemTitle;
        let trustedProblemContent;
        let trustedProblemDocId;
        try {
            const pdoc = await hydrooj_1.ProblemModel.get(domainId, problemId, ['title', 'content', 'html', 'reference', 'docId']);
            if (pdoc) {
                trustedProblemTitle = pdoc.title;
                trustedProblemDocId = pdoc.docId;
                // Hydro 5 新题面存于 problem.statement，document.content 为空时回退读取
                const content = await (0, problemStatement_1.resolveProblemContent)(pdoc, domainId);
                // 题目内容可能是字符串或 JSON 对象（多语言支持）
                if (typeof content === 'string') {
                    trustedProblemContent = content;
                }
                else if (content && typeof content === 'object') {
                    // 多语言内容，取第一个可用的值
                    const values = Object.values(content);
                    trustedProblemContent = values[0] || '';
                }
            }
        }
        catch (err) {
            // 题目获取失败不阻塞主流程，但不使用白名单
            console.warn('[ChatHandler] 获取题目内容失败，白名单将为空:', err);
        }
        // 题目内容截断(超过 500 字符) - 用于白名单和 System Prompt
        let processedProblemContent;
        if (trustedProblemContent) {
            if (trustedProblemContent.length > limits_1.PROMPT_LIMITS.MAX_PROBLEM_CONTENT_SUMMARY) {
                processedProblemContent = trustedProblemContent.substring(0, limits_1.PROMPT_LIMITS.MAX_PROBLEM_CONTENT_SUMMARY) + '...';
            }
            else {
                processedProblemContent = trustedProblemContent;
            }
        }
        // 验证用户输入
        // validateInput 现在同时做长度校验和越狱关键词检测，防止学生尝试修改系统规则
        // 使用服务端获取的可信题目内容作为白名单，避免客户端注入绕过检测
        const validation = promptService.validateInput(userThinking, processedCode, extraJailbreakPatterns.length ? extraJailbreakPatterns : undefined, processedProblemContent);
        if (!validation.valid) {
            if (validation.matchedPattern) {
                await this.rejectSafetyViolation({
                    validation,
                    jailbreakLogModel,
                    domainId,
                    userId,
                    conversationId,
                    problemId,
                    questionType,
                    fallbackMatchedText: userThinking,
                });
                return null;
            }
            this.response.status = 400;
            this.response.body = {
                error: validation.errorKey
                    ? (0, i18nHelper_1.translateWithParams)(this, validation.errorKey, ...(validation.errorParams || []))
                    : (validation.error || this.translate('ai_helper_err_input_validation_failed')),
                code: 'INPUT_VALIDATION_FAILED',
                category: 'input_validation',
                retryable: false,
            };
            this.response.type = 'application/json';
            return null;
        }
        // 构造 system prompt
        // 优先使用服务端获取的可信题目标题，其次使用前端传入的，最后使用题目ID
        const problemTitleStr = trustedProblemTitle || problemTitle || (0, i18nHelper_1.translateWithParams)(this, 'ai_helper_problem_fallback_title', problemId);
        const userLang = this.user?.viewLang || this.session?.viewLang || undefined;
        const systemPrompt = promptService.buildSystemPrompt(problemTitleStr, processedProblemContent, customSystemPromptTemplate, userLang);
        // 处理对话会话 (新建或复用)
        let currentConversationId;
        if (conversationId) {
            // 验证 conversationId 格式
            if (!mongo_1.ObjectId.isValid(conversationId)) {
                this.response.status = 400;
                this.response.body = {
                    error: this.translate('ai_helper_err_invalid_conversation_id'),
                    code: 'INVALID_CONVERSATION_ID'
                };
                this.response.type = 'application/json';
                return null;
            }
            // 复用已有会话（验证所有权）
            const conversation = await conversationModel.findById(conversationId);
            if (!conversation) {
                this.response.status = 404;
                this.response.body = {
                    error: this.translate('ai_helper_err_conversation_not_found'),
                    code: 'CONVERSATION_NOT_FOUND'
                };
                this.response.type = 'application/json';
                return null;
            }
            // 验证会话归属当前用户和当前域
            if (conversation.userId !== userId || conversation.domainId !== domainId) {
                this.response.status = 403;
                this.response.body = {
                    error: this.translate('ai_helper_err_conversation_access_denied'),
                    code: 'CONVERSATION_ACCESS_DENIED'
                };
                this.response.type = 'application/json';
                return null;
            }
            currentConversationId = conversation._id;
        }
        else {
            // 创建新会话（记录学生当时在该域所属的小组，用于按班级统计）
            const now = new Date();
            const groupNames = await (0, hydroGroupService_1.snapshotGroupNames)(this.ctx.db, domainId, userId);
            currentConversationId = await conversationModel.create({
                domainId,
                userId,
                problemId,
                classId: undefined,
                groupNames,
                groupSource: 'snapshot',
                startTime: now,
                endTime: now,
                messageCount: 0,
                isEffective: false,
                tags: [],
                metadata: {
                    problemTitle: problemTitleStr,
                    problemContent: processedProblemContent,
                    offTopicStrike: 0
                }
            });
        }
        // P0-3: 组合最近三条学生消息，拦截跨轮次拆分的注入/答案索取指令。
        // 此查询也复用于后续历史提示词构造，避免同一请求重复读取消息。
        const priorConversationMessages = await messageModel.findRecentByConversationId(currentConversationId, 6);
        const sequenceValidation = promptService.validateConversationSequence(priorConversationMessages
            .filter((message) => message.role === 'student')
            .map((message) => message.content || ''), userThinking, extraJailbreakPatterns.length ? extraJailbreakPatterns : undefined, processedProblemContent);
        if (!sequenceValidation.valid && sequenceValidation.matchedPattern) {
            await this.rejectSafetyViolation({
                validation: sequenceValidation,
                jailbreakLogModel,
                domainId,
                userId,
                conversationId: currentConversationId.toHexString(),
                problemId,
                questionType,
                fallbackMatchedText: userThinking,
            });
            return null;
        }
        // P0-1: Clarify 锚点校验
        if (questionType === 'clarify') {
            const sourceMessage = await messageModel.findById(clarifySourceAiMessageId);
            if (!sourceMessage || sourceMessage.role !== 'ai') {
                this.response.status = 400;
                this.response.body = {
                    error: this.translate('ai_helper_err_clarify_source_invalid'),
                    code: 'CLARIFY_ANCHOR_INVALID'
                };
                this.response.type = 'application/json';
                return null;
            }
            if (sourceMessage.conversationId.toHexString() !== currentConversationId.toHexString()) {
                this.response.status = 400;
                this.response.body = {
                    error: this.translate('ai_helper_err_clarify_source_mismatch'),
                    code: 'CLARIFY_ANCHOR_INVALID'
                };
                this.response.type = 'application/json';
                return null;
            }
            // 内容包含校验（支持归一化匹配）
            const sourceContentNorm = normalizeText(sourceMessage.content);
            if (!sourceMessage.content.includes(clarifySelectedTextRaw)
                && !sourceContentNorm.includes(clarifySelectedTextNorm)) {
                this.response.status = 400;
                this.response.body = {
                    error: this.translate('ai_helper_err_clarify_text_not_found'),
                    code: 'CLARIFY_ANCHOR_INVALID'
                };
                this.response.type = 'application/json';
                return null;
            }
        }
        // P1-2: 偏题检测（在 LLM 调用前执行）。按用户跨会话计数（窗口默认 24 小时，FR-037）：
        // 第 1 次照常回答并计次；第 2 次起记为偏题违规、扣信誉，返回固定回复且不计次。
        const topicGuardConfig = (0, configSections_1.normalizeTopicGuardConfig)(aiConfig?.topicGuardConfig);
        const topicGuardService = new topicGuardService_1.TopicGuardService();
        const topicResult = topicGuardService.evaluate(userThinking, {
            code: processedCode,
            problemTitle: problemTitleStr,
            problemContent: processedProblemContent,
            codeExemptMinChars: topicGuardConfig.codeExemptMinChars,
            customKeywords: topicGuardConfig.customOffTopicKeywords,
        });
        if (topicResult.isOffTopic) {
            let strikeCount = 1;
            let penaltyCounterId;
            let penaltyEventId;
            try {
                const sequence = await jailbreakLogModel.nextPenaltySequence(userId, 'off_topic', new Date(), topicGuardConfig.strikeWindowHours * 60 * 60 * 1000);
                strikeCount = sequence.currentCount;
                penaltyCounterId = sequence.counterId;
                penaltyEventId = sequence.eventId;
            }
            catch (err) {
                console.warn('[ChatHandler] 偏题计数失败，本次按第 1 次处理:', err instanceof Error ? err.message : err);
            }
            if (strikeCount >= 2) {
                const safetyEventId = await this.recordOffTopicViolation({
                    jailbreakLogModel,
                    domainId,
                    userId,
                    conversationId: currentConversationId,
                    problemId,
                    questionType,
                    matchedKeyword: topicResult.matchedKeyword || '',
                    userThinking,
                    penaltyCounterId,
                    penaltyEventId,
                });
                const fixedReply = this.translate('ai_helper_err_off_topic_reply');
                // 先保存学生消息，确保会话消息顺序与实际轮次一致
                const studentMessageTimestamp = new Date();
                await messageModel.create({
                    conversationId: currentConversationId,
                    role: 'student',
                    content: userThinking,
                    timestamp: studentMessageTimestamp,
                    questionType: questionType,
                    attachedCode: includeCode && !!processedCode,
                    attachedError: false
                });
                await conversationModel.incrementMessageCount(currentConversationId);
                const aiMessageTimestamp = new Date();
                const aiMessageId = await messageModel.create({
                    conversationId: currentConversationId,
                    role: 'ai',
                    content: fixedReply,
                    timestamp: aiMessageTimestamp,
                    metadata: { topicGuardBypassedLLM: true }
                });
                await conversationModel.incrementMessageCount(currentConversationId);
                await conversationModel.updateEndTime(currentConversationId, aiMessageTimestamp);
                const response = {
                    conversationId: currentConversationId.toHexString(),
                    message: {
                        id: aiMessageId.toHexString(),
                        role: 'ai',
                        content: fixedReply,
                        timestamp: aiMessageTimestamp.toISOString()
                    },
                    offTopicViolation: { ...(safetyEventId ? { safetyEventId } : {}), appealAllowed: !!safetyEventId },
                };
                this.response.body = response;
                this.response.type = 'application/json';
                return null;
            }
        }
        // 查询评测数据（debug 类型时自动附带）
        let judgeInfo;
        if (questionType === 'debug') {
            try {
                const pidForRecord = trustedProblemDocId;
                if (typeof pidForRecord === 'number') {
                    const pendingStatuses = [
                        hydrooj_1.STATUS.STATUS_WAITING, hydrooj_1.STATUS.STATUS_FETCHED,
                        hydrooj_1.STATUS.STATUS_COMPILING, hydrooj_1.STATUS.STATUS_JUDGING
                    ];
                    const failureStatuses = [
                        hydrooj_1.STATUS.STATUS_WRONG_ANSWER,
                        hydrooj_1.STATUS.STATUS_TIME_LIMIT_EXCEEDED,
                        hydrooj_1.STATUS.STATUS_MEMORY_LIMIT_EXCEEDED,
                        hydrooj_1.STATUS.STATUS_OUTPUT_LIMIT_EXCEEDED,
                        hydrooj_1.STATUS.STATUS_RUNTIME_ERROR,
                        hydrooj_1.STATUS.STATUS_COMPILE_ERROR,
                        hydrooj_1.STATUS.STATUS_SYSTEM_ERROR,
                        hydrooj_1.STATUS.STATUS_ETC,
                        hydrooj_1.STATUS.STATUS_HACKED,
                        hydrooj_1.STATUS.STATUS_FORMAT_ERROR
                    ].filter((s) => typeof s === 'number');
                    const statusFilter = failureStatuses.length
                        ? { $in: failureStatuses }
                        : { $nin: [hydrooj_1.STATUS.STATUS_ACCEPTED, ...pendingStatuses] };
                    const coll = hydrooj_1.db.collection('record');
                    const queryBase = {
                        domainId,
                        uid: userId,
                        pid: pidForRecord,
                        status: statusFilter
                    };
                    const findOptions = {
                        sort: { _id: -1 },
                        projection: {
                            status: 1,
                            score: 1,
                            testCases: { $slice: 80 },
                            compilerTexts: { $slice: -5 },
                            judgeTexts: { $slice: -5 },
                            lang: 1
                        }
                    };
                    let recordDoc = null;
                    if (effectiveContestId) {
                        recordDoc = await coll.findOne({
                            ...queryBase,
                            contest: new mongo_1.ObjectId(effectiveContestId)
                        }, findOptions);
                    }
                    if (!recordDoc) {
                        recordDoc = await coll.findOne({
                            ...queryBase,
                            contest: null
                        }, findOptions);
                    }
                    if (recordDoc) {
                        judgeInfo = (0, judgeInfoService_1.formatJudgeInfo)(recordDoc);
                    }
                }
            }
            catch (err) {
                console.warn('[ChatHandler] 获取评测数据失败:', err);
            }
        }
        // 保存学生消息到数据库
        await messageModel.create({
            conversationId: currentConversationId,
            role: 'student',
            content: userThinking,
            timestamp: new Date(),
            questionType: questionType,
            attachedCode: includeCode && !!processedCode,
            attachedError: !!judgeInfo,
            metadata: processedCode ? {
                codeLength: processedCode.length,
                codeWarning,
                codeContent: processedCode
            } : undefined
        });
        // 增加会话的消息计数
        await conversationModel.incrementMessageCount(currentConversationId);
        // 历史上下文净化：已重写/偏题的消息不再进入模型；
        // 旧版已存储的学生输入也重新经过当前安全规则，但不重复记录或惩罚。
        const historyMessages = promptService.filterSafeConversationHistory(priorConversationMessages
            .filter((msg) => !msg.metadata?.safetyRewritten && !msg.metadata?.topicGuardBypassedLLM), extraJailbreakPatterns.length ? extraJailbreakPatterns : undefined, processedProblemContent)
            .map((msg) => ({
            role: msg.role,
            content: msg.content
        }));
        // 构造 user prompt（包含历史上下文 + clarify 锚点信息 + 评测数据）
        const userPrompt = promptService.buildUserPrompt(questionType, userThinking, processedCode, judgeInfo, historyMessages, clarifySelectedTextRaw || undefined);
        // 准备消息数组
        const messages = [
            { role: 'user', content: userPrompt }
        ];
        // 从数据库配置创建多模型 AI 客户端（支持 fallback）
        let multiModelClient;
        try {
            multiModelClient = await (0, openaiClient_1.createMultiModelClientFromConfig)(this.ctx, aiConfig ?? undefined, 'studentChat');
        }
        catch (error) {
            // 配置不存在或不完整
            console.error('[AI Helper] 创建 AI 客户端失败:', error);
            this.response.status = 500;
            this.response.body = { error: this.translate('ai_helper_err_ai_unavailable') };
            this.response.type = 'application/json';
            return null;
        }
        return {
            userId,
            domainId,
            questionType: questionType,
            userThinking,
            includeCode,
            processedCode,
            codeWarning,
            problemTitleStr,
            processedProblemContent,
            currentConversationId,
            systemPrompt,
            messages,
            multiModelClient,
            conversationModel,
            messageModel,
            aiConfig,
            budgetWarning,
            judgeInfo,
            effectiveContestId,
        };
    }
    async handleStreamResponse(p) {
        // Access Koa context via HandlerCommon.context (NOT this.request.ctx — HydroRequest is a plain object)
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const koaCtx = this.context;
        const rawRes = koaCtx?.res;
        if (!rawRes) {
            return this.handleJsonResponse(p);
        }
        // Prevent Koa from auto-responding and disable compression for SSE
        koaCtx.respond = false;
        if ('compress' in koaCtx)
            koaCtx.compress = false;
        // Optimise socket for streaming: disable Nagle, remove timeout
        const rawReq = koaCtx.req;
        rawReq?.socket?.setNoDelay?.(true);
        rawReq?.socket?.setTimeout?.(0);
        const sse = (0, sseHelper_1.createSSEWriter)(rawRes);
        // Send meta event
        sse.writeEvent('meta', { conversationId: p.currentConversationId.toHexString() });
        // Keepalive timer
        const keepaliveTimer = setInterval(() => {
            sse.writeComment('keepalive');
        }, limits_1.API_DEFAULTS.SSE_KEEPALIVE_INTERVAL_MS);
        // AbortController for client disconnect
        const requestAc = new AbortController();
        const onClose = () => requestAc.abort();
        rawReq?.on?.('close', onClose);
        let fullContent = '';
        let streamUsage;
        let usedModel;
        const outputSafetyService = new outputSafetyService_1.OutputSafetyService();
        const sanitize = (content) => {
            const result = outputSafetyService.sanitize(content, {
                questionType: p.questionType,
                problemTitle: p.problemTitleStr,
                problemContent: p.processedProblemContent,
                offTopicReplacement: this.translate('ai_helper_safety_off_topic_replacement'),
                codeTruncatedComment: this.translate('ai_helper_safety_code_truncated'),
                solutionBlockedMessage: this.translate('ai_helper_safety_solution_blocked'),
            });
            return { ...result, content: result.replacementKey ? this.translate(result.replacementKey) : result.content };
        };
        const safeStream = new safeOutputStream_1.SafeOutputStream(sanitize);
        let publishedContent = '';
        const publish = (content) => {
            if (content === publishedContent)
                return;
            if (content.startsWith(publishedContent)) {
                sse.writeEvent('chunk', { content: content.slice(publishedContent.length) });
            }
            else {
                sse.writeEvent('replace', { content });
            }
            publishedContent = content;
        };
        try {
            const aiStart = Date.now();
            const streamResult = await p.multiModelClient.chatStream(p.messages, p.systemPrompt, {
                signal: requestAc.signal,
                callbacks: {
                    onChunk: (content) => {
                        fullContent += content;
                        const checked = safeStream.push(content);
                        if (checked !== undefined)
                            publish(checked);
                    },
                    onReset: () => {
                        fullContent = '';
                        streamUsage = undefined;
                        safeStream.reset();
                        publish('');
                    },
                    onDone: (result) => {
                        fullContent = result.content;
                        streamUsage = result.usage;
                    },
                    onError: (error) => {
                        sse.writeEvent('error', {
                            error: this.translate(openaiClient_1.USER_ERROR_MESSAGE_KEYS[error.category]),
                            category: error.category,
                            retryable: error.isRetryable,
                        });
                        try {
                            this.ctx.get('errorReporter')?.capture('api_failure', error.category, error.message, error.httpStatus, error.stack, error.context);
                            this.ctx.get('requestStatsModel')?.recordFailure(error.category);
                        }
                        catch { /* non-critical */ }
                    },
                },
            });
            usedModel = streamResult.usedModel;
            const aiLatencyMs = Date.now() - aiStart;
            console.log(`[Perf] AI Stream Response: ${aiLatencyMs}ms`);
            console.log(`[AI Helper] 使用模型 (stream): ${usedModel.endpointName}/${usedModel.modelName}`);
            try {
                this.ctx.get('requestStatsModel')?.recordSuccess(aiLatencyMs);
            }
            catch { /* non-critical */ }
            this.ctx.get('featureStatsModel')?.recordSuccess('student_chat').catch(() => { });
            // 降级成功上报
            if (streamResult.fallbackErrors?.length) {
                try {
                    this.ctx.get('errorReporter')?.capture('api_degraded', streamResult.fallbackErrors[0].category, `Primary failed, succeeded on ${usedModel.endpointName}/${usedModel.modelName}`, undefined, undefined, { endpointId: usedModel.endpointId, succeededOn: `${usedModel.endpointName}/${usedModel.modelName}`, attempts: streamResult.fallbackErrors, totalAttempts: streamResult.fallbackErrors.length + 1 });
                }
                catch { /* non-critical */ }
            }
            // Safety filter on complete content
            const safetyResult = sanitize(fullContent);
            fullContent = safetyResult.content;
            // Reconcile the checked preview with the authoritative full-response scan.
            publish(fullContent);
            // Save AI message to DB
            const aiMessageTimestamp = new Date();
            const aiMessageMetadata = {};
            if (safetyResult.rewritten)
                aiMessageMetadata.safetyRewritten = true;
            if (streamUsage) {
                aiMessageMetadata.promptTokens = streamUsage.promptTokens;
                aiMessageMetadata.completionTokens = streamUsage.completionTokens;
                aiMessageMetadata.totalTokens = streamUsage.totalTokens;
            }
            if (usedModel)
                aiMessageMetadata.modelName = usedModel.modelName;
            if (aiLatencyMs > 0)
                aiMessageMetadata.latencyMs = aiLatencyMs;
            const aiMessageId = await p.messageModel.create({
                conversationId: p.currentConversationId,
                role: 'ai',
                content: fullContent,
                timestamp: aiMessageTimestamp,
                metadata: Object.keys(aiMessageMetadata).length > 0 ? aiMessageMetadata : undefined,
            });
            await p.conversationModel.incrementMessageCount(p.currentConversationId);
            await p.conversationModel.updateEndTime(p.currentConversationId, aiMessageTimestamp);
            // 拿到 AI 回复：确认计次
            const quota = await this.confirmQuota();
            // Send done event
            sse.writeEvent('done', {
                messageId: aiMessageId.toHexString(),
                usage: streamUsage ? {
                    promptTokens: streamUsage.promptTokens,
                    completionTokens: streamUsage.completionTokens,
                    totalTokens: streamUsage.totalTokens,
                } : undefined,
                budgetWarning: p.budgetWarning || null,
                ...(quota ? { quota } : {}),
            });
            // Async: record token usage
            if (streamUsage && streamUsage.totalTokens > 0 && usedModel) {
                const capturedUsedModel = usedModel;
                const capturedUsage = streamUsage;
                void (async () => {
                    try {
                        const tokenUsageModel = this.ctx.get('tokenUsageModel');
                        await tokenUsageModel.recordUsage({
                            domainId: p.domainId,
                            userId: p.userId,
                            conversationId: p.currentConversationId,
                            messageId: aiMessageId,
                            endpointId: capturedUsedModel.endpointId,
                            endpointName: capturedUsedModel.endpointName,
                            modelName: capturedUsedModel.modelName,
                            promptTokens: capturedUsage.promptTokens,
                            completionTokens: capturedUsage.completionTokens,
                            totalTokens: capturedUsage.totalTokens,
                            questionType: p.questionType,
                            latencyMs: aiLatencyMs,
                        });
                        const convColl = this.ctx.db.collection('ai_conversations');
                        await convColl.updateOne({ _id: p.currentConversationId }, { $inc: { 'metadata.totalTokens': capturedUsage.totalTokens } });
                    }
                    catch (err) {
                        console.error('[ChatHandler] 记录 token 用量失败:', err);
                    }
                })();
            }
            // Async: effectiveness analysis
            try {
                const effectivenessService = new effectivenessService_1.EffectivenessService(this.ctx);
                void effectivenessService.analyzeConversation(p.currentConversationId).catch((err) => this.ctx.logger.error('Effectiveness analyze failed', err));
            }
            catch (err) {
                this.ctx.logger.error('Schedule effectiveness analyze failed', err);
            }
        }
        catch (error) {
            // 学生中途停止但已产生回复内容：计 1 次（FR-012）；其余失败在 post() 结束时退还
            if (error instanceof openaiClient_1.AIServiceError && error.category === 'aborted' && fullContent.trim()) {
                await this.confirmQuota();
            }
            try {
                const er = this.ctx.get('errorReporter');
                const rsm = this.ctx.get('requestStatsModel');
                if (error instanceof openaiClient_1.AIServiceError) {
                    er?.capture('api_failure', error.category, error.message, error.httpStatus, error.stack, error.context);
                    rsm?.recordFailure(error.category);
                }
                else {
                    er?.capture('api_failure', 'unknown', error instanceof Error ? error.message : String(error));
                    rsm?.recordFailure('unknown');
                }
            }
            catch { /* non-critical */ }
            if (!sse.closed) {
                if (error instanceof openaiClient_1.AIServiceError) {
                    sse.writeEvent('error', {
                        error: this.translate(openaiClient_1.USER_ERROR_MESSAGE_KEYS[error.category]),
                        category: error.category,
                        retryable: error.isRetryable,
                    });
                }
                else {
                    sse.writeEvent('error', {
                        error: this.translate('ai_helper_err_ai_unknown'),
                        category: 'unknown',
                        retryable: true,
                    });
                }
            }
        }
        finally {
            clearInterval(keepaliveTimer);
            rawReq?.removeListener?.('close', onClose);
            sse.end();
        }
    }
    async handleJsonResponse(p) {
        // 调用 AI 服务(支持多模型 fallback + L4 请求级超时)
        let aiResponse;
        let aiResult = null;
        let aiLatencyMs = 0;
        // L4 请求级 AbortController
        const requestAc = new AbortController();
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const koaCtx = this.context;
        const rawReq = koaCtx?.req;
        const rawRes = koaCtx?.res;
        // 提前检查客户端是否已真实断开：只认 aborted / 底层 socket 已销毁。
        // 不能用 req.destroyed/'close'——POST body 被 body-parser 读完后，请求可读流会
        // 按正常生命周期置 destroyed=true 并触发 'close'，此时客户端仍在等响应。
        if (rawReq?.aborted || rawReq?.socket?.destroyed) {
            this.response.status = 499;
            this.response.body = { error: this.translate('ai_helper_err_ai_aborted') };
            this.response.type = 'application/json';
            return;
        }
        // 真实断开检测挂在响应连接上：res 'close' 且响应尚未写完才中止
        const onClose = () => { if (!rawRes?.writableEnded)
            requestAc.abort(); };
        rawRes?.on?.('close', onClose);
        // L4: 请求级超时 — 基于配置值 + 10s buffer，确保比 L3 晚触发
        const configTimeoutMs = (p.aiConfig?.timeoutSeconds || 30) * 1000;
        const requestTimer = setTimeout(() => requestAc.abort(), configTimeoutMs + 10000);
        try {
            const aiStart = Date.now();
            const result = await p.multiModelClient.chat(p.messages, p.systemPrompt, { signal: requestAc.signal });
            aiLatencyMs = Date.now() - aiStart;
            console.log(`[Perf] AI Response: ${aiLatencyMs}ms`);
            aiResponse = result.content;
            aiResult = result;
            console.log(`[AI Helper] 使用模型: ${result.usedModel.endpointName}/${result.usedModel.modelName}`);
            // 记录成功请求
            try {
                this.ctx.get('requestStatsModel')?.recordSuccess(aiLatencyMs);
            }
            catch { /* non-critical */ }
            this.ctx.get('featureStatsModel')?.recordSuccess('student_chat').catch(() => { });
            // 降级成功上报
            if (result.fallbackErrors?.length) {
                try {
                    this.ctx.get('errorReporter')?.capture('api_degraded', result.fallbackErrors[0].category, `Primary failed, succeeded on ${result.usedModel.endpointName}/${result.usedModel.modelName}`, undefined, undefined, { endpointId: result.usedModel.endpointId, succeededOn: `${result.usedModel.endpointName}/${result.usedModel.modelName}`, attempts: result.fallbackErrors, totalAttempts: result.fallbackErrors.length + 1 });
                }
                catch { /* non-critical */ }
            }
        }
        catch (error) {
            console.error('[AI Helper] AI 调用失败:', error);
            // 上报错误到遥测
            try {
                const er = this.ctx.get('errorReporter');
                const rsm = this.ctx.get('requestStatsModel');
                if (error instanceof openaiClient_1.AIServiceError) {
                    er?.capture('api_failure', error.category, error.message, error.httpStatus, error.stack, error.context);
                    rsm?.recordFailure(error.category);
                }
                else {
                    er?.capture('api_failure', 'unknown', error instanceof Error ? error.message : String(error));
                    rsm?.recordFailure('unknown');
                }
            }
            catch { /* non-critical */ }
            if (error instanceof openaiClient_1.AIServiceError) {
                this.response.status = (0, openaiClient_1.getHttpStatusForCategory)(error.category);
                this.response.body = {
                    error: this.translate(openaiClient_1.USER_ERROR_MESSAGE_KEYS[error.category]),
                    code: `AI_${error.category.toUpperCase()}`,
                    category: error.category,
                    retryable: error.isRetryable,
                };
            }
            else {
                this.response.status = 500;
                this.response.body = {
                    error: this.translate('ai_helper_err_ai_unknown'),
                    code: 'AI_UNKNOWN',
                    category: 'unknown',
                    retryable: true,
                };
            }
            this.response.type = 'application/json';
            return;
        }
        finally {
            clearTimeout(requestTimer);
            rawRes?.removeListener?.('close', onClose);
        }
        // P0-2: 输出安全后处理（AI 响应返回后、保存到数据库前）
        const outputSafetyService = new outputSafetyService_1.OutputSafetyService();
        const safetyResult = outputSafetyService.sanitize(aiResponse, {
            questionType: p.questionType,
            problemTitle: p.problemTitleStr,
            problemContent: p.processedProblemContent,
            offTopicReplacement: this.translate('ai_helper_safety_off_topic_replacement'),
            codeTruncatedComment: this.translate('ai_helper_safety_code_truncated'),
            solutionBlockedMessage: this.translate('ai_helper_safety_solution_blocked')
        });
        aiResponse = safetyResult.replacementKey
            ? this.translate(safetyResult.replacementKey)
            : safetyResult.content;
        // 保存 AI 消息到数据库（含 token 用量元数据）
        const aiMessageTimestamp = new Date();
        const aiMessageMetadata = {};
        if (safetyResult.rewritten)
            aiMessageMetadata.safetyRewritten = true;
        if (aiResult?.usage) {
            aiMessageMetadata.promptTokens = aiResult.usage.promptTokens;
            aiMessageMetadata.completionTokens = aiResult.usage.completionTokens;
            aiMessageMetadata.totalTokens = aiResult.usage.totalTokens;
        }
        if (aiResult?.usedModel) {
            aiMessageMetadata.modelName = aiResult.usedModel.modelName;
        }
        if (aiLatencyMs > 0) {
            aiMessageMetadata.latencyMs = aiLatencyMs;
        }
        const aiMessageId = await p.messageModel.create({
            conversationId: p.currentConversationId,
            role: 'ai',
            content: aiResponse,
            timestamp: aiMessageTimestamp,
            metadata: Object.keys(aiMessageMetadata).length > 0 ? aiMessageMetadata : undefined
        });
        // 增加会话的消息计数并更新结束时间
        await p.conversationModel.incrementMessageCount(p.currentConversationId);
        await p.conversationModel.updateEndTime(p.currentConversationId, aiMessageTimestamp);
        // 拿到 AI 回复：确认计次
        const quota = await this.confirmQuota();
        // 异步记录 token 用量（不阻塞主流程）
        if (aiResult?.usage && aiResult.usedModel && aiResult.usage.totalTokens > 0) {
            const { usedModel: um, usage: usg } = aiResult;
            void (async () => {
                try {
                    const tokenUsageModel = this.ctx.get('tokenUsageModel');
                    await tokenUsageModel.recordUsage({
                        domainId: p.domainId,
                        userId: p.userId,
                        conversationId: p.currentConversationId,
                        messageId: aiMessageId,
                        endpointId: um.endpointId,
                        endpointName: um.endpointName,
                        modelName: um.modelName,
                        promptTokens: usg.promptTokens,
                        completionTokens: usg.completionTokens,
                        totalTokens: usg.totalTokens,
                        questionType: p.questionType,
                        latencyMs: aiLatencyMs,
                    });
                    // $inc conversation metadata.totalTokens
                    const convColl = this.ctx.db.collection('ai_conversations');
                    await convColl.updateOne({ _id: p.currentConversationId }, { $inc: { 'metadata.totalTokens': usg.totalTokens } });
                }
                catch (err) {
                    console.error('[ChatHandler] 记录 token 用量失败:', err);
                }
            })();
        }
        // 后台异步触发有效对话判定（不阻塞主流程）
        try {
            const effectivenessService = new effectivenessService_1.EffectivenessService(this.ctx);
            void effectivenessService.analyzeConversation(p.currentConversationId).catch((err) => this.ctx.logger.error('Effectiveness analyze failed', err));
        }
        catch (err) {
            // 捕获同步错误（如构造函数异常），记录日志但不影响主流程
            this.ctx.logger.error('Schedule effectiveness analyze failed', err);
        }
        // 构造响应 (返回真实的 conversationId + AI 消息 ID)
        const response = {
            conversationId: p.currentConversationId.toHexString(),
            message: {
                id: aiMessageId.toHexString(),
                role: 'ai',
                content: aiResponse,
                timestamp: aiMessageTimestamp.toISOString()
            },
            ...(quota ? { quota } : {}),
        };
        // 如果代码被截断,添加警告信息
        if (p.codeWarning) {
            response.codeWarning = p.codeWarning;
        }
        if (p.judgeInfo) {
            response.hasJudgeInfo = true;
        }
        if (aiResult?.usage) {
            response.tokenUsage = {
                promptTokens: aiResult.usage.promptTokens,
                completionTokens: aiResult.usage.completionTokens,
                totalTokens: aiResult.usage.totalTokens,
            };
        }
        if (p.budgetWarning) {
            response.budgetWarning = p.budgetWarning;
        }
        this.response.body = response;
        this.response.type = 'application/json';
    }
}
exports.ChatHandler = ChatHandler;
// 导出路由权限配置 - 需要用户登录
exports.ChatHandlerPriv = hydrooj_1.PRIV.PRIV_USER_PROFILE;
/**
 * 学生可对自己的待复核安全记录申请人工复核；申诉本身不会解除冷却。
 */
class SafetyAppealHandler extends hydrooj_1.Handler {
    async post({ id }) {
        try {
            if ((0, csrfHelper_1.rejectIfCsrfInvalid)(this))
                return;
            if (!mongo_1.ObjectId.isValid(id)) {
                this.response.status = 400;
                this.response.body = {
                    error: this.translate('ai_helper_err_safety_appeal_invalid'),
                    code: 'INVALID_SAFETY_EVENT_ID',
                };
                this.response.type = 'application/json';
                return;
            }
            const reason = typeof this.request.body?.reason === 'string'
                ? this.request.body.reason.trim()
                : '';
            if (reason.length > 300) {
                this.response.status = 400;
                this.response.body = {
                    error: this.translate('ai_helper_err_safety_appeal_reason_too_long'),
                    code: 'SAFETY_APPEAL_REASON_TOO_LONG',
                };
                this.response.type = 'application/json';
                return;
            }
            const jailbreakLogModel = this.ctx.get('jailbreakLogModel');
            const appealResult = await jailbreakLogModel.appealByStudent(id, Number(this.user._id), reason || undefined);
            if (appealResult === 'unavailable') {
                this.response.status = 404;
                this.response.body = {
                    error: this.translate('ai_helper_err_safety_appeal_unavailable'),
                    code: 'SAFETY_APPEAL_UNAVAILABLE',
                };
                this.response.type = 'application/json';
                return;
            }
            this.response.body = {
                success: true,
                alreadySubmitted: appealResult === 'already_submitted',
                message: this.translate('ai_helper_safety_appeal_submitted'),
            };
            this.response.type = 'application/json';
        }
        catch (err) {
            console.error('[AI Helper] SafetyAppealHandler error:', err instanceof Error ? err.message : 'unknown');
            this.response.status = 500;
            this.response.body = {
                error: this.translate('ai_helper_err_safety_appeal_failed'),
                code: 'SAFETY_APPEAL_FAILED',
            };
            this.response.type = 'application/json';
        }
    }
}
exports.SafetyAppealHandler = SafetyAppealHandler;
exports.SafetyAppealHandlerPriv = hydrooj_1.PRIV.PRIV_USER_PROFILE;
function hasUnsafeCustomRegexStructure(patternText) {
    // 回溯型 JS RegExp 无法设置执行超时，因此仅接受可线性扫描的保守子集：
    // 不允许分组、回溯引用、通配符和一般量词；只允许由确定非空白字面量分隔的 \s+ / \s*。
    if (/[()]/.test(patternText) || /\\[1-9]/.test(patternText))
        return true;
    let escaped = false;
    let inCharacterClass = false;
    let branchRequiresCharacter = false;
    let separatorSinceWhitespaceRepeat = true;
    for (let index = 0; index < patternText.length; index += 1) {
        const char = patternText[index];
        if (inCharacterClass) {
            if (escaped) {
                escaped = false;
                continue;
            }
            if (char === '\\') {
                escaped = true;
                continue;
            }
            if (char === ']') {
                inCharacterClass = false;
                branchRequiresCharacter = true;
            }
            continue;
        }
        if (char === '\\') {
            const token = patternText[index + 1];
            if (!token || /[1-9]/.test(token))
                return true;
            const quantifier = patternText[index + 2];
            if (quantifier === '+' || quantifier === '*') {
                if (token !== 's' || !separatorSinceWhitespaceRepeat)
                    return true;
                branchRequiresCharacter || (branchRequiresCharacter = quantifier === '+');
                separatorSinceWhitespaceRepeat = false;
                index += 2;
                continue;
            }
            const safeConsumingEscapes = new Set(['s', 'd', 'w', 'S', 'n', 'r', 't', 'f', 'v']);
            const escapedLiterals = new Set(['\\', '.', '-', '/', '^', '$', '|', '[', ']', '{', '}', '?', '*', '+']);
            if (!safeConsumingEscapes.has(token) && !escapedLiterals.has(token))
                return true;
            branchRequiresCharacter = true;
            if (['d', 'w', 'S'].includes(token) || escapedLiterals.has(token)) {
                separatorSinceWhitespaceRepeat = true;
            }
            index += 1;
            continue;
        }
        if (char === '|') {
            if (!branchRequiresCharacter)
                return true;
            branchRequiresCharacter = false;
            separatorSinceWhitespaceRepeat = true;
            continue;
        }
        if (char === '[') {
            inCharacterClass = true;
            continue;
        }
        if (char === '.' || char === '?' || char === '+' || char === '*' || char === '{' || char === '}')
            return true;
        if (char === '^' || char === '$')
            continue;
        branchRequiresCharacter = true;
        if (!/\s/.test(char))
            separatorSinceWhitespaceRepeat = true;
    }
    return escaped || inCharacterClass || !branchRequiresCharacter;
}
function parseExtraJailbreakPatterns(raw) {
    if (!raw) {
        return [];
    }
    const MAX_CUSTOM_RULES = 50;
    const MAX_PATTERN_LENGTH = 200;
    const MAX_RULE_TEXT_LENGTH = 10000;
    const patterns = [];
    const lines = raw.slice(0, MAX_RULE_TEXT_LENGTH).split(/\r?\n/).slice(0, MAX_CUSTOM_RULES);
    for (const line of lines) {
        const patternText = line.trim();
        if (!patternText)
            continue;
        if (patternText.length > MAX_PATTERN_LENGTH || hasUnsafeCustomRegexStructure(patternText)) {
            console.warn('[ChatHandler] 自定义越狱规则过长或可能导致高开销回溯，已跳过:', patternText.slice(0, 80));
            continue;
        }
        try {
            patterns.push(new RegExp(patternText, 'gi'));
        }
        catch (err) {
            console.warn('[ChatHandler] 自定义越狱规则解析失败，已跳过:', patternText, err);
        }
    }
    return patterns;
}
/**
 * ProblemStatusHandler - 查询用户在指定题目的提交状态
 * GET /ai-helper/problem-status/:problemId
 * 返回用户是否已 AC 该题，以及最近一次 AC 的代码
 */
class ProblemStatusHandler extends hydrooj_1.Handler {
    async get({ problemId }) {
        // 限流：30 次/60秒，fail-open（只读端点）
        if (await (0, rateLimitHelper_1.applyRateLimit)(this, {
            op: 'ai_problem_status', periodSecs: 60, maxOps: 30,
            failOpen: true,
            errorMessage: 'ai_helper_err_rate_limited',
        }))
            return;
        // 输入验证：problemId 不能为空且长度合理
        if (!problemId || typeof problemId !== 'string' || problemId.length > 50) {
            this.response.status = 400;
            this.response.body = { error: this.translate('ai_helper_err_invalid_problem_id') };
            this.response.type = 'application/json';
            return;
        }
        const userId = this.user._id;
        const domainId = (0, domainHelper_1.getDomainId)(this);
        // 先获取题目文档，获取数字类型的 docId（RecordDoc.pid 是 number 类型）；
        // 同时取出面板题目卡片需要的题号、标题，以及判断查看权限需要的字段
        const pdoc = await hydrooj_1.ProblemModel.get(domainId, problemId, ['docId', 'pid', 'title', 'hidden', 'owner', 'maintainer']);
        if (!pdoc) {
            // 题目不存在时返回 hasAccepted: false
            this.response.body = { hasAccepted: false };
            this.response.type = 'application/json';
            return;
        }
        // 性能优化:使用 findOne 直接获取最新 AC 记录
        const dbStart = Date.now();
        const acRecordDoc = await hydrooj_1.db.collection('record').findOne({
            domainId,
            uid: userId,
            pid: pdoc.docId,
            status: hydrooj_1.STATUS.STATUS_ACCEPTED
        }, {
            sort: { _id: -1 }, // 需要排序以获取最新代码
            projection: { status: 1, code: 1, lang: 1 }
        });
        console.log(`[Perf] Status Check: ${Date.now() - dbStart}ms`);
        const hasAccepted = !!acRecordDoc;
        const acCode = acRecordDoc?.code;
        const acLang = acRecordDoc?.lang;
        // 题目卡片信息：只给能查看这道题的用户返回，避免通过猜题号拿到隐藏题的标题
        const tid = this.request.query?.tid;
        const problem = await canViewProblem(this, domainId, pdoc, tid)
            ? { problemId: pdoc.pid || `P${pdoc.docId}`, title: pdoc.title }
            : undefined;
        this.response.body = {
            hasAccepted,
            acCode, // 最近一次 AC 的代码
            acLang, // 代码语言
            problem,
        };
        this.response.type = 'application/json';
    }
}
exports.ProblemStatusHandler = ProblemStatusHandler;
/**
 * 当前用户能否查看这道题，规则与 Hydro 题目页（ProblemDetailHandler._prepare）一致：
 * - 题库中：ProblemModel.canViewBy（需要查看题目权限；隐藏题仅作者、维护者或有隐藏题权限的人可见）；
 * - 带 tid（比赛/作业中打开）：题目在该比赛/作业中、已开始，且用户已参加或已结束。
 * 任何异常都按不可见处理。
 */
async function canViewProblem(handler, domainId, pdoc, tid) {
    try {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        if (hydrooj_1.ProblemModel.canViewBy(pdoc, handler.user))
            return true;
        if (typeof tid !== 'string' || !mongo_1.ObjectId.isValid(tid))
            return false;
        const tdoc = await hydrooj_1.ContestModel.get(domainId, new mongo_1.ObjectId(tid));
        if (!tdoc?.pids?.includes(pdoc.docId))
            return false;
        if (hydrooj_1.ContestModel.isNotStarted(tdoc))
            return false;
        const tsdoc = await hydrooj_1.ContestModel.getStatus(domainId, tdoc.docId, handler.user._id);
        return hydrooj_1.ContestModel.isDone(tdoc, tsdoc) || !!(tsdoc?.attend && tsdoc.startAt);
    }
    catch (err) {
        console.warn('[ProblemStatusHandler] 题目查看权限检查失败:', err instanceof Error ? err.message : String(err));
        return false;
    }
}
exports.ProblemStatusHandlerPriv = hydrooj_1.PRIV.PRIV_USER_PROFILE;
//# sourceMappingURL=studentHandler.js.map