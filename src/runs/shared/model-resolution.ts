import { splitKnownThinkingSuffix as splitThinkingSuffix, type ModelInfo as AvailableModelInfo } from "../../shared/model-info.ts";
import { checkModelScope, SCOPED_PATTERN, type ModelScopeCheckRule, type ModelScopeViolation, type ModelSource } from "./model-scope.ts";
import { editDistance } from "../../shared/edit-distance.ts";

export type { AvailableModelInfo };

export interface ModelSelectionEvidence {
	model?: string;
	requestedModel?: string;
	/** Registry selection only: no child request was made for the missing primary. */
	fallbackSelected?: true;
}

export { splitThinkingSuffix };

/**
 * Aliases apply only to the resolved launch candidate (without its thinking suffix) and the exact raw response ID.
 * When the child's live selection is a Pi virtual model, assistant messages name the physical model it dispatched
 * to, so the virtual selection's provider/id is compared exactly with the launch candidate instead.
 */
export function formatSubagentModelVerificationError(
	expectedModel: string,
	observedModel: string,
	availableModels: AvailableModelInfo[] | undefined,
	modelResponseAliases?: Record<string, string[]>,
	observedVirtualModel?: string,
): string | undefined {
	if (!availableModels || availableModels.length === 0) return undefined;
	const expectedBase = splitThinkingSuffix(expectedModel).baseModel;
	if (observedVirtualModel !== undefined) {
		return observedVirtualModel === expectedBase ? undefined : `model_verification_failed: native Pi child selected virtual model '${observedVirtualModel}', but the launch candidate was '${expectedModel}'. modelResponseAliases does not apply to a virtual-model selection.`;
	}
	if (modelResponseAliases && Object.hasOwn(modelResponseAliases, expectedBase)
		&& modelResponseAliases[expectedBase]?.includes(observedModel)) return undefined;
	const observedBase = splitThinkingSuffix(observedModel).baseModel;
	if (expectedBase === observedBase) return undefined;
	const expectedEntry = availableModels.find((entry) => entry.fullId === expectedBase);
	if (expectedEntry) {
		if (expectedEntry.id === observedBase) return undefined;
		const expectedIdLeaf = expectedEntry.id.slice(expectedEntry.id.lastIndexOf("/") + 1);
		const expectedFullIdLeaf = expectedEntry.fullId.slice(expectedEntry.fullId.lastIndexOf("/") + 1);
		if (expectedIdLeaf === observedBase || expectedFullIdLeaf === observedBase) return undefined;
	}
	return `model_verification_failed: native Pi child reported a different model than the launch candidate. Expected '${expectedModel}' but observed '${observedModel}'. If you have independently verified this response ID identifies the requested model, declare the exact mapping in modelResponseAliases in ~/.pi/agent/extensions/subagent/config.json (see docs/configuration.md#modelresponsealiases). Use the resolved provider/model ID without its thinking suffix as the key. This leaves the outgoing request unchanged. Configuration changes affect new independent native runs; resumed native runs retain their launch-time declaration. External CLI adapters do not use this setting.`;
}

export const INHERIT_MODEL = "inherit";

/** Minimal shape of the parent session's in-memory model (`ctx.model`). */
export interface ParentModel {
	provider: string;
	id: string;
}

export function normalizeParentModel(model: unknown): ParentModel | undefined {
	if (!model || typeof model !== "object") return undefined;
	const candidate = model as { provider?: unknown; id?: unknown };
	if (typeof candidate.provider !== "string" || typeof candidate.id !== "string") return undefined;
	if (!candidate.provider || !candidate.id) return undefined;
	return { provider: candidate.provider, id: candidate.id };
}

/**
 * Provider/id ids of the host session's scoped-model snapshot (`ctx.scopedModels`).
 * Pi reports an empty set when the session is unscoped (nothing configured, or no
 * pattern matched), and then allows every model; `scoped` narrows that to `inherit`.
 */
export function scopedModelIdsFromContext(ctx: { scopedModels?: ReadonlyArray<{ model?: unknown }> }): string[] {
	const scoped = ctx.scopedModels;
	if (!Array.isArray(scoped)) return [];
	const ids: string[] = [];
	for (const entry of scoped) {
		const model = entry?.model;
		const normalized = normalizeParentModel(model);
		if (normalized) ids.push(`${normalized.provider}/${normalized.id}`);
	}
	return ids;
}

/**
 * Normalize a model id or provider segment for fuzzy comparison: case-fold,
 * treat dots/underscores as dashes (so `4.5` matches `4-5`), and collapse
 * repeated separators.
 */
export function normalizeModelSegment(segment: string): string {
	return segment
		.toLowerCase()
		.replace(/[._]+/g, "-")
		.replace(/-+/g, "-")
		.replace(/^-|-$/g, "");
}

function isPlausibleDateStamp(year: string, month: string, day: string): boolean {
	const yyyy = Number(year);
	const mm = Number(month);
	const dd = Number(day);
	return yyyy >= 1900 && yyyy <= 2099 && mm >= 1 && mm <= 12 && dd >= 1 && dd <= 31;
}

/** Drop a trailing date stamp (`-20251001` or `-2025-10-01`) so dated and undated ids match. */
function stripTrailingDateStamp(segment: string): string {
	const dashed = /^(.*)-(\d{4})-(\d{2})-(\d{2})$/.exec(segment);
	if (dashed && isPlausibleDateStamp(dashed[2]!, dashed[3]!, dashed[4]!)) return dashed[1]!;
	const compact = /^(.*)-(\d{4})(\d{2})(\d{2})$/.exec(segment);
	if (compact && isPlausibleDateStamp(compact[2]!, compact[3]!, compact[4]!)) return compact[1]!;
	return segment;
}

/**
 * Every provider in Pi's full catalog, signed in or not, read only when a query's prefix is not an available
 * provider. Without it, a query naming a provider the user is not signed in to would be read as an `owner/name` id
 * and could match that id under another provider (OpenRouter's `anthropic/...` copies), running and billing a
 * different account.
 */
export type KnownProviders = () => readonly string[];

function isRegisteredProvider(provider: string, availableModels: AvailableModelInfo[], knownProviders?: KnownProviders): boolean {
	const normalized = normalizeModelSegment(provider);
	return availableModels.some((entry) => normalizeModelSegment(entry.provider) === normalized)
		|| (knownProviders?.().some((name) => normalizeModelSegment(name) === normalized) ?? false);
}

/** {@link KnownProviders} for one launch; the full catalog is copied at most once. */
export function knownModelProviders(registry: { getAll(): ReadonlyArray<{ provider: string }> }): KnownProviders {
	let providers: string[] | undefined;
	return () => providers ??= [...new Set(registry.getAll().map((model) => model.provider))];
}

/**
 * Split `provider/id` only when the first path segment is a known provider.
 * Hugging Face-style `owner/name` ids therefore stay intact unless `owner` is
 * itself a provider Pi knows. `:` and `.` keep the same rule.
 */
function splitQualifiedModelQuery(
	baseModel: string,
	availableModels: AvailableModelInfo[],
	knownProviders?: KnownProviders,
): { queryProvider?: string; queryIdRaw: string } {
	const slashIdx = baseModel.indexOf("/");
	if (slashIdx !== -1) {
		const providerPart = baseModel.slice(0, slashIdx);
		if (isRegisteredProvider(providerPart, availableModels, knownProviders)) {
			return { queryProvider: normalizeModelSegment(providerPart), queryIdRaw: baseModel.slice(slashIdx + 1) };
		}
		return { queryIdRaw: baseModel };
	}
	const providerSeparators = [":", "."];
	for (const separator of providerSeparators) {
		const separatorIdx = baseModel.indexOf(separator);
		if (separatorIdx <= 0) continue;
		const providerPart = baseModel.slice(0, separatorIdx);
		if (!isRegisteredProvider(providerPart, availableModels, knownProviders)) continue;
		return { queryProvider: normalizeModelSegment(providerPart), queryIdRaw: baseModel.slice(separatorIdx + 1) };
	}
	return { queryIdRaw: baseModel };
}

function resolveExactIdMatches(
	baseModel: string,
	availableModels: AvailableModelInfo[],
	preferredProvider?: string,
): string | undefined {
	const exactMatches = availableModels.filter((entry) => entry.id === baseModel);
	if (preferredProvider) {
		const preferredMatch = exactMatches.find((entry) => entry.provider === preferredProvider);
		if (preferredMatch) return preferredMatch.fullId;
	}
	if (exactMatches.length === 1) return exactMatches[0]!.fullId;
	return undefined;
}

function resolveBaseModelCandidate(
	baseModel: string,
	availableModels: AvailableModelInfo[],
	preferredProvider?: string,
	knownProviders?: KnownProviders,
): string | undefined {
	const exact = availableModels.find((entry) => entry.fullId === baseModel);
	if (exact) return exact.fullId;

	const { queryProvider } = splitQualifiedModelQuery(baseModel, availableModels, knownProviders);
	if (queryProvider === undefined) {
		const exactId = resolveExactIdMatches(baseModel, availableModels, preferredProvider);
		if (exactId) return exactId;
	}

	const fuzzy = fuzzyResolveModel(baseModel, availableModels, preferredProvider, knownProviders);
	if (fuzzy || queryProvider === undefined) return fuzzy;
	// Some catalogs (OpenRouter's `openrouter/auto-beta`) repeat the provider inside the id.
	const queryId = normalizeModelSegment(baseModel);
	const prefixedIdMatches = availableModels.filter((entry) => normalizeModelSegment(entry.id) === queryId && normalizeModelSegment(entry.provider) === queryProvider);
	return prefixedIdMatches.length === 1 ? prefixedIdMatches[0]!.fullId : undefined;
}

/**
 * Fuzzy-resolve a base model id (thinking suffix already stripped) against the
 * registry, tolerating separator, case, and optional date-stamp differences so
 * users do not have to spell provider/model exactly. A slash is a provider
 * prefix only when that prefix is a known provider; otherwise the whole
 * string is the model id (Hugging Face `owner/name`). A qualified provider
 * query only matches within the named provider — this never silently switches
 * providers for security/cost-sensitive configs. Returns the matched `fullId`,
 * or `undefined` when there is no match or the match is ambiguous across
 * providers (and no `preferredProvider` disambiguates).
 */
export function fuzzyResolveModel(
	baseModel: string,
	availableModels: AvailableModelInfo[],
	preferredProvider?: string,
	knownProviders?: KnownProviders,
): string | undefined {
	const { queryProvider, queryIdRaw } = splitQualifiedModelQuery(baseModel, availableModels, knownProviders);
	const queryId = normalizeModelSegment(queryIdRaw);
	const queryIdNoDate = stripTrailingDateStamp(queryId);

	const candidates = availableModels.filter((entry) => {
		const entryId = normalizeModelSegment(entry.id);
		if (entryId !== queryId && stripTrailingDateStamp(entryId) !== queryIdNoDate) return false;
		if (queryProvider !== undefined && normalizeModelSegment(entry.provider) !== queryProvider) return false;
		return true;
	});
	if (candidates.length === 0) return undefined;
	if (preferredProvider) {
		const preferredProviderNorm = normalizeModelSegment(preferredProvider);
		const preferred = candidates.find((entry) => normalizeModelSegment(entry.provider) === preferredProviderNorm);
		if (preferred) return preferred.fullId;
	}
	if (candidates.length === 1) return candidates[0]!.fullId;
	return undefined;
}

/**
 * Resolve a possibly-loose model id to a canonical `provider/id` (plus any
 * thinking suffix). Exact registry matches win; fuzzy normalization
 * (separator/case/date-stamp via {@link fuzzyResolveModel}) is a fallback so
 * spelling differences still resolve. Never switches providers for a qualified
 * query.
 */
export function resolveModelCandidate(
	model: string | undefined,
	availableModels: AvailableModelInfo[] | undefined,
	preferredProvider?: string,
	knownProviders?: KnownProviders,
): string | undefined {
	if (!model) return undefined;
	if (!availableModels || availableModels.length === 0) return model;

	const resolvedWhole = resolveBaseModelCandidate(model, availableModels, preferredProvider, knownProviders);
	if (resolvedWhole) return resolvedWhole;

	const { baseModel, thinkingSuffix } = splitThinkingSuffix(model);
	if (!thinkingSuffix) return model;
	const resolvedBase = resolveBaseModelCandidate(baseModel, availableModels, preferredProvider, knownProviders);
	if (resolvedBase) return `${resolvedBase}${thinkingSuffix}`;
	return model;
}

function resolveSubagentModelCandidate(
	model: string,
	availableModels: AvailableModelInfo[] | undefined,
	preferredProvider?: string,
	knownProviders?: KnownProviders,
): string | undefined {
	if (!availableModels || availableModels.length === 0) return model;
	const resolvedWhole = resolveBaseModelCandidate(model, availableModels, preferredProvider, knownProviders);
	if (resolvedWhole) return resolvedWhole;
	const { baseModel, thinkingSuffix } = splitThinkingSuffix(model);
	const resolvedBase = thinkingSuffix ? resolveBaseModelCandidate(baseModel, availableModels, preferredProvider, knownProviders) : undefined;
	return resolvedBase ? `${resolvedBase}${thinkingSuffix}` : undefined;
}

function suggestAlternateProviderModel(
	model: string,
	availableModels: AvailableModelInfo[] | undefined,
	knownProviders?: KnownProviders,
): string | undefined {
	if (!availableModels || availableModels.length === 0) return undefined;
	const { baseModel, thinkingSuffix } = splitThinkingSuffix(model);
	const { queryProvider, queryIdRaw } = splitQualifiedModelQuery(baseModel, availableModels, knownProviders);
	if (queryProvider === undefined) return undefined;
	// Without knownProviders the whole query reads as an owner/name id, which finds catalogs such as OpenRouter's `anthropic/...`.
	const suggestion = resolveBaseModelCandidate(queryIdRaw, availableModels) ?? resolveBaseModelCandidate(baseModel, availableModels);
	if (!suggestion) return undefined;
	const matched = availableModels.find((entry) => entry.fullId === suggestion);
	if (!matched || normalizeModelSegment(matched.provider) === queryProvider) return undefined;
	return `${suggestion}${thinkingSuffix}`;
}

const MAX_MODEL_CANDIDATES = 5;

/** Exact registry ids for an unresolved request: the same id under any provider first, then near spellings. */
function closestModelCandidates(model: string, availableModels: AvailableModelInfo[] | undefined, knownProviders?: KnownProviders): string[] {
	if (!availableModels || availableModels.length === 0) return [];
	const { baseModel, thinkingSuffix } = splitThinkingSuffix(model);
	const { queryProvider, queryIdRaw } = splitQualifiedModelQuery(baseModel, availableModels, knownProviders);
	const queryId = normalizeModelSegment(queryIdRaw);
	const queryIdNoDate = stripTrailingDateStamp(queryId);
	return availableModels
		.map((entry) => {
			const id = normalizeModelSegment(entry.id);
			const distance = editDistance(queryId, id);
			return {
				fullId: entry.fullId,
				sameId: id === queryId || stripTrailingDateStamp(id) === queryIdNoDate,
				sameProvider: normalizeModelSegment(entry.provider) === queryProvider,
				distance,
				close: distance <= Math.max(2, Math.floor(id.length / 3)),
			};
		})
		.filter((entry) => entry.sameId || entry.close)
		.sort((left, right) => Number(right.sameId) - Number(left.sameId) || left.distance - right.distance || Number(right.sameProvider) - Number(left.sameProvider) || left.fullId.localeCompare(right.fullId))
		.slice(0, MAX_MODEL_CANDIDATES)
		.map((entry) => `${entry.fullId}${thinkingSuffix}`);
}

/** A configured pin that launch refuses because the registry cannot resolve it. An empty registry checks nothing. */
export function isUnavailableSubagentModel(
	model: string | undefined,
	availableModels: AvailableModelInfo[] | undefined,
	preferredProvider?: string,
	knownProviders?: KnownProviders,
): boolean {
	const trimmed = model?.trim();
	if (!trimmed || trimmed === INHERIT_MODEL || !availableModels?.length) return false;
	return resolveSubagentModelCandidate(trimmed, availableModels, preferredProvider, knownProviders) === undefined;
}

function resolveRequiredSubagentModelCandidate(
	model: string,
	availableModels: AvailableModelInfo[] | undefined,
	preferredProvider?: string,
	knownProviders?: KnownProviders,
): string {
	const resolved = resolveSubagentModelCandidate(model, availableModels, preferredProvider, knownProviders);
	if (resolved) return resolved;
	const suggestion = suggestAlternateProviderModel(model, availableModels, knownProviders);
	const candidates = closestModelCandidates(model, availableModels, knownProviders).filter((candidate) => candidate !== suggestion);
	throw new Error(
		`Unknown subagent model '${model}' in the active Pi model registry.${suggestion ? ` Did you mean '${suggestion}'?` : ""}${candidates.length ? ` Closest registry models: ${candidates.join(", ")}.` : ""}`,
	);
}

export interface ResolveSubagentModelOverrideOptions {
	/** When set with `enforce: true`, out-of-scope models are rejected. */
	scope?: ModelScopeCheckRule | ModelScopeCheckRule[];
	/** Origin of the requested model: explicit caller-supplied (hard error) vs inherited (warn). Defaults to `"inherited"`. */
	source?: ModelSource;
	/** Called for warn-severity violations instead of `console.warn`. */
	onWarn?: (violation: ModelScopeViolation) => void;
	knownProviders?: KnownProviders;
}

function defaultScopeWarn(violation: ModelScopeViolation): void {
	console.warn(`[pi-subagents] ${violation.message}`);
}

function configuredScopes(scope: ModelScopeCheckRule | ModelScopeCheckRule[] | undefined): ModelScopeCheckRule[] {
	return scope ? (Array.isArray(scope) ? scope : [scope]) : [];
}

function throwForUnresolvedEnforcedReservedScope(scope: ModelScopeCheckRule | ModelScopeCheckRule[] | undefined, includeMixed = false): void {
	const unresolvedReservedScope = configuredScopes(scope)
		.find((entry) => entry.enforce === true && (includeMixed
			? entry.allow?.some((pattern) => pattern === INHERIT_MODEL || pattern === SCOPED_PATTERN)
			: entry.allow?.length === 1 && (entry.allow[0] === INHERIT_MODEL || entry.allow[0] === SCOPED_PATTERN)));
	if (!unresolvedReservedScope) return;
	const origin = unresolvedReservedScope.origin ?? "modelScope";
	const token = unresolvedReservedScope.allow?.includes(INHERIT_MODEL) ? INHERIT_MODEL : SCOPED_PATTERN;
	throw new Error(`Cannot enforce subagent model scope (${origin}): '${token}' requires a current parent session model.`);
}

function enforceModelScopes(
	model: string,
	scope: ModelScopeCheckRule | ModelScopeCheckRule[] | undefined,
	source: ModelSource,
	onWarn: ((violation: ModelScopeViolation) => void) | undefined,
): void {
	const violations = configuredScopes(scope)
		.map((entry) => checkModelScope(model, entry, source))
		.filter((violation): violation is ModelScopeViolation => violation !== undefined);
	const error = violations.find((violation) => violation.severity === "error");
	if (error) throw new Error(error.message);
	for (const violation of violations) (onWarn ?? defaultScopeWarn)(violation);
}

/**
 * Resolve the `--model` override passed to a spawned subagent.
 *
 * When no model is requested (`undefined`, `false`, empty, or the `"inherit"`
 * sentinel), the child must inherit the parent session's *in-memory* model
 * (`provider/id`) instead of being left to resolve its own model. Without an
 * explicit `provider/id`, the child falls back to the global
 * `~/.pi/agent/settings.json` default, which is shared across every open PI
 * session — so a different session that last changed its model in the TUI would
 * silently contaminate this session's subagents (see issue #266). Passing an
 * explicit `provider/id` keeps each session's children isolated to that
 * session's model.
 *
 * An explicitly requested model string is resolved via {@link resolveModelCandidate}.
 * When `options.scope.enforce` is on, an out-of-scope resolved model throws for
 * an explicit (`source: "explicit"`) request and warns for an inherited one,
 * unless strict scope enforcement makes inherited violations hard errors.
 */
export function resolveSubagentModelOverride(
	requestedModel: string | boolean | undefined,
	parentModel: ParentModel | undefined,
	availableModels: AvailableModelInfo[] | undefined,
	preferredProvider?: string,
	options?: ResolveSubagentModelOverrideOptions,
): string | undefined {
	const trimmed = typeof requestedModel === "string" ? requestedModel.trim() : "";
	const explicit = trimmed && trimmed !== INHERIT_MODEL ? trimmed : undefined;
	if (!parentModel) throwForUnresolvedEnforcedReservedScope(options?.scope, explicit === undefined || options?.source === "inherited");
	let resolved: string | undefined;
	if (explicit === undefined) {
		resolved = parentModel ? `${parentModel.provider}/${parentModel.id}` : undefined;
	} else if (options?.source === "explicit") {
		resolved = resolveRequiredSubagentModelCandidate(explicit, availableModels, preferredProvider, options.knownProviders);
	} else {
		resolved = resolveSubagentModelCandidate(explicit, availableModels, preferredProvider, options?.knownProviders);
		// An inherited model the registry does not know passes through unchecked.
		if (!resolved) return explicit;
	}
	if (resolved && options?.scope) {
		const source: ModelSource = explicit === undefined ? "inherited" : (options.source ?? "inherited");
		enforceModelScopes(resolved, options.scope, source, options.onWarn);
	}
	return resolved;
}

export function resolveEffectiveSubagentModel(
	explicitModel: string | boolean | undefined,
	agentModel: string | boolean | undefined,
	parentModel: ParentModel | undefined,
	availableModels: AvailableModelInfo[] | undefined,
	preferredProvider?: string,
	options?: ResolveSubagentModelOverrideOptions,
): string | undefined {
	const source = options?.source ?? (explicitModel !== undefined ? "explicit" : "inherited");
	const resolved = resolveSubagentModelOverride(
		explicitModel ?? agentModel,
		parentModel,
		availableModels,
		preferredProvider,
		{ ...options, source },
	);
	if (resolved || explicitModel === undefined) return resolved;
	return resolveSubagentModelOverride(
		agentModel,
		parentModel,
		availableModels,
		preferredProvider,
		{ ...options, source: options?.source ?? "inherited" },
	);
}

export type ModelOrigin = ModelSource | "configured";

export interface ResolveModelSelectionOptions {
	scope?: ModelScopeCheckRule | ModelScopeCheckRule[];
	onWarn?: (violation: ModelScopeViolation) => void;
	/** The primary model came from the running parent session, not configuration. */
	primaryModelFromParent?: boolean;
	origin?: ModelOrigin;
	knownProviders?: KnownProviders;
	/** Used only when a configured (not explicit or inherited) primary is unregistered. */
	fallbackModels?: readonly string[];
}

export function resolveModelOrigin(input: {
	explicitModel?: string | boolean;
	agentModel?: string | boolean;
	parentModel?: ParentModel;
	fromParent?: boolean;
	storedOrigin?: ModelOrigin;
}): ModelOrigin {
	if (input.storedOrigin) return input.storedOrigin;
	if (input.fromParent) return "inherited";
	if (inheritsParentModel(input.explicitModel, input.agentModel, input.parentModel)) return "inherited";
	const trimmed = typeof input.explicitModel === "string" ? input.explicitModel.trim() : "";
	return trimmed && trimmed !== INHERIT_MODEL ? "explicit" : "configured";
}

export function inheritsParentModel(
	explicitModel: string | boolean | undefined,
	agentModel: string | boolean | undefined,
	parentModel: ParentModel | undefined,
): boolean {
	const requestedModel = explicitModel ?? agentModel;
	const trimmed = typeof requestedModel === "string" ? requestedModel.trim() : "";
	return Boolean(parentModel && (!trimmed || trimmed === INHERIT_MODEL));
}

export function resolveModelSelection(
	model: string | undefined,
	availableModels: AvailableModelInfo[] | undefined,
	preferredProvider?: string,
	options?: ResolveModelSelectionOptions,
): ModelSelectionEvidence {
	if (!model) throwForUnresolvedEnforcedReservedScope(options?.scope, true);
	const origin = options?.origin ?? (options?.primaryModelFromParent ? "inherited" : "configured");
	const requestedModel = origin === "inherited" ? undefined : model;
	const scopes = configuredScopes(options?.scope);
	let resolved = model?.trim();
	// An absent configured primary fails before the runtime retry loop can run.
	// Resolve the existing ordered fallbacks here instead; never catch scope errors
	// or reinterpret an explicit pin / inherited model as permission to switch.
	if (model && origin === "configured" && !options?.primaryModelFromParent
		&& !resolveSubagentModelCandidate(model.trim(), availableModels, preferredProvider, options?.knownProviders)) {
		const fallback = resolveZeroProgressFallbackModels(model, options?.fallbackModels, availableModels, preferredProvider, options)[0];
		if (fallback) {
			console.warn(`[pi-subagents] Configured model '${model}' is unavailable in this environment; selecting fallback '${fallback}' before child launch.`);
			return { model: fallback, requestedModel, fallbackSelected: true };
		}
	}
	if (model && (origin === "explicit" || (origin !== "inherited" && !options?.primaryModelFromParent))) {
		resolved = resolveRequiredSubagentModelCandidate(model.trim(), availableModels, preferredProvider, options?.knownProviders);
		if (origin === "explicit") enforceModelScopes(resolved, scopes, "explicit", options?.onWarn);
	}
	if (resolved && scopes.some((scope) => scope.enforce === true && scope.strict === true)) {
		enforceModelScopes(resolved, scopes, "inherited", options?.onWarn);
	}
	return { ...(resolved ? { model: resolved } : {}), ...(requestedModel ? { requestedModel } : {}) };
}

/** Resolve the ordered different-model/provider candidates that may be tried only
 * after a verified zero-progress failure. Unknown candidates are skipped, model
 * scope is enforced, and the primary is never returned again. */
export function resolveZeroProgressFallbackModels(
	primaryModel: string | undefined,
	fallbackModels: readonly string[] | undefined,
	availableModels: AvailableModelInfo[] | undefined,
	preferredProvider?: string,
	options?: { scope?: ModelScopeCheckRule | ModelScopeCheckRule[]; onWarn?: (violation: ModelScopeViolation) => void; knownProviders?: KnownProviders },
): string[] {
	if (!fallbackModels?.length) return [];
	const seen = new Set<string>();
	if (primaryModel) seen.add(splitThinkingSuffix(primaryModel).baseModel);
	const resolved: string[] = [];
	for (const fallback of fallbackModels) {
		const candidate = resolveSubagentModelCandidate(fallback, availableModels, preferredProvider, options?.knownProviders);
		if (!candidate) {
			console.warn(`[pi-subagents] Skipping fallback model '${fallback}' because it is unavailable in this environment.`);
			continue;
		}
		const key = splitThinkingSuffix(candidate).baseModel;
		if (seen.has(key)) continue;
		enforceModelScopes(candidate, options?.scope, "inherited", options?.onWarn);
		seen.add(key);
		resolved.push(candidate);
	}
	return resolved;
}

const TOOL_FAILURE_PREFIX = /^[\w.:@/-]+ failed (?:(?:\(exit \d+\):)|(?:with exit code \d+))(?:\s|$)/i;
const ZERO_PROGRESS_MODEL_FAILURE_PATTERNS = [
	/model_verification_failed/i,
	/^REQUEST_LIMIT_EXCEEDED$/,
	/\b40[13]\b/,
	/\b429\b/,
	/\b5\d\d\b/,
	/rate\s*limit/i,
	/usage\s*limit/i,
	/too many requests/i,
	/quota/i,
	/billing/i,
	/credit/i,
	/auth(?:entication)?/i,
	/unauthori[sz]ed/i,
	/forbidden/i,
	/api key/i,
	/token expired/i,
	/invalid key/i,
	/provider.*unavailable/i,
	/model.*(?:unavailable|disabled|not found|load|fail|error)/i,
	/unknown model/i,
	/overloaded/i,
	/service unavailable/i,
	/temporar(?:ily)? unavailable/i,
	/connection\s+(?:error|reset|closed|aborted|refused)/i,
	/fetch failed/i,
	/network error/i,
	/socket hang up/i,
	/stream ended without finish_reason/i,
	/upstream/i,
	/timed? out/i,
	/timeout/i,
	/internal server error/i,
	/cold.?start/i,
	/empty response/i,
	/no output/i,
];

function messageHasUsefulProgress(message: unknown): boolean {
	if (!message || typeof message !== "object") return false;
	const value = message as { role?: unknown; content?: unknown };
	if (value.role === "toolResult") return true;
	if (value.role !== "assistant" || !Array.isArray(value.content)) return false;
	return value.content.some((part) => {
		if (!part || typeof part !== "object") return true;
		const typed = part as { type?: unknown; text?: unknown };
		if (typed.type === "text") return typeof typed.text !== "string" || typed.text.trim().length > 0;
		return true;
	});
}

function hasPostLaunchUserInput(messages: readonly unknown[]): boolean {
	let initialTaskSeen = false;
	for (const message of messages) {
		if (!message || typeof message !== "object") continue;
		const value = message as { role?: unknown; content?: unknown };
		if (value.role !== "user") continue;
		const text = typeof value.content === "string"
			? value.content
			: Array.isArray(value.content)
				? value.content.map((part) => part && typeof part === "object" && (part as { type?: unknown }).type === "text" ? (part as { text?: unknown }).text : "").filter((part): part is string => typeof part === "string").join("\n")
				: "";
		if (!initialTaskSeen && text.startsWith("Task: ")) {
			initialTaskSeen = true;
			continue;
		}
		return true;
	}
	return false;
}

/** Admit a new different-model attempt only before the child has produced any
 * useful output or tool history. A trusted terminal provider error is eligible
 * regardless of status text; launch-time failures without a terminal message
 * must match a bounded provider/model pattern. */
export function isZeroProgressModelFailureAttempt(input: {
	error?: string;
	messages?: readonly unknown[];
	toolCount?: number;
}): boolean {
	if (!input.error || TOOL_FAILURE_PREFIX.test(input.error.trim()) || (input.toolCount ?? 0) > 0) return false;
	const messages = input.messages ?? [];
	if (hasPostLaunchUserInput(messages) || messages.some(messageHasUsefulProgress)) return false;
	for (let index = messages.length - 1; index >= 0; index--) {
		const message = messages[index];
		if (!message || typeof message !== "object") continue;
		const terminal = message as { role?: unknown; stopReason?: unknown; errorMessage?: unknown };
		if (terminal.role !== "assistant") continue;
		if (terminal.stopReason === "error" && typeof terminal.errorMessage === "string" && terminal.errorMessage.trim()) {
			return terminal.errorMessage.trim() === input.error.trim();
		}
		break;
	}
	return ZERO_PROGRESS_MODEL_FAILURE_PATTERNS.some((pattern) => pattern.test(input.error!));
}

export function formatZeroProgressFallbackNote(model: string, error: string | undefined, nextModel: string): string {
	const status = error?.match(/\b(?:40[13]|429|5\d\d)\b/)?.[0];
	const category = status
		? `HTTP ${status}`
		: /model_verification_failed/i.test(error ?? "")
			? "model verification failure"
			: /rate\s*limit|usage\s*limit|quota/i.test(error ?? "")
				? "rate/quota failure"
				: "provider/model failure";
	return `[fallback] ${model} failed before producing output or tools (${category}). Retrying the original task with ${nextModel}.`;
}

/** A deliberately small user message: the existing transcript carries the task and completed tool results. */
export const SAME_SESSION_ACCOUNT_FALLBACK_NOTICE =
	"The previous account reached a runtime rate or quota limit. Continue the same task from the existing conversation and completed tool results. Do not repeat completed tool calls or redo completed work.";

function parseModelKey(fullId: string): { provider?: string; modelId: string } {
	const trimmed = splitThinkingSuffix(fullId.trim()).baseModel;
	const slash = trimmed.indexOf("/");
	if (slash === -1) return { modelId: trimmed };
	return { provider: trimmed.slice(0, slash), modelId: trimmed.slice(slash + 1) };
}

const RUNTIME_RATE_LIMIT_PATTERNS = [
	/rate\s*limit/i,
	/usage\s*limit/i,
	/too many requests/i,
	/\b429\b/,
	/quota/i,
];

function accountProviderFamily(provider: string | undefined): string | undefined {
	if (!provider) return undefined;
	if (/^anthropic(?:-\d+|-account-\d+)?$/i.test(provider)) return "anthropic";
	if (/^openai-codex(?:-\d+|-account-\d+)?$/i.test(provider)) return "openai-codex";
	const legacy = /^(.*)-account-\d+$/i.exec(provider);
	return legacy?.[1]?.toLowerCase() ?? provider.toLowerCase();
}

/** Only account aliases for the exact same model are eligible for post-tool continuation. */
export function isSameModelAccountFallback(currentModel: string | undefined, nextModel: string | undefined): boolean {
	if (!currentModel || !nextModel) return false;
	const current = parseModelKey(currentModel);
	const next = parseModelKey(nextModel);
	if (!current.provider || !next.provider || current.modelId !== next.modelId) return false;
	const currentFamily = accountProviderFamily(current.provider);
	return currentFamily === accountProviderFamily(next.provider) && current.provider.toLowerCase() !== next.provider.toLowerCase();
}

/** Resolve configured fallback models, retaining only exact-model aliases from the
 * same supported account family. Cross-provider/model entries never become live
 * same-session continuation targets. Unknown candidates are skipped. */
export function resolveSameModelAccountFallbacks(
	currentModel: string | undefined,
	fallbackModels: readonly string[] | undefined,
	availableModels: AvailableModelInfo[] | undefined,
	preferredProvider?: string,
	options?: { scope?: ModelScopeCheckRule | ModelScopeCheckRule[]; onWarn?: (violation: ModelScopeViolation) => void; knownProviders?: KnownProviders },
): string[] {
	if (!currentModel || !fallbackModels?.length || !availableModels?.length) return [];
	const resolved: string[] = [];
	for (const fallback of fallbackModels) {
		const candidate = resolveSubagentModelCandidate(fallback, availableModels, preferredProvider, options?.knownProviders);
		if (!candidate || !isSameModelAccountFallback(currentModel, candidate)) continue;
		enforceModelScopes(candidate, options?.scope, "inherited", options?.onWarn);
		if (!resolved.includes(candidate)) resolved.push(candidate);
	}
	return resolved;
}

function completedToolHistory(messages: readonly unknown[]): { completed: number; safe: boolean } {
	const pending = new Set<string>();
	let completed = 0;
	for (const raw of messages) {
		if (!raw || typeof raw !== "object") continue;
		const message = raw as { role?: unknown; content?: unknown; toolCallId?: unknown; isError?: unknown };
		if (message.role === "assistant" && Array.isArray(message.content)) {
			for (const part of message.content) {
				if (!part || typeof part !== "object" || (part as { type?: unknown }).type !== "toolCall") continue;
				const id = (part as { id?: unknown }).id;
				if (typeof id !== "string" || !id) return { completed, safe: false };
				pending.add(id);
			}
		}
		if (message.role !== "toolResult") continue;
		if (message.isError === true || typeof message.toolCallId !== "string" || !pending.delete(message.toolCallId)) {
			return { completed, safe: false };
		}
		completed++;
	}
	return { completed, safe: pending.size === 0 };
}

/**
 * Fail closed unless a trusted terminal assistant rate/quota error follows a
 * fully paired, error-free tool history. Tool text merely mentioning 429 can
 * never satisfy this predicate.
 */
export function canContinueSameSessionAfterRateLimit(input: {
	currentModel?: string;
	nextModel?: string;
	error?: string;
	messages?: readonly unknown[];
	toolCount?: number;
	currentTool?: string;
	cancelled?: boolean;
	budgetExhausted?: boolean;
	structuredOutputInvoked?: boolean;
}): boolean {
	if (!isSameModelAccountFallback(input.currentModel, input.nextModel)) return false;
	if (input.cancelled || input.budgetExhausted || input.structuredOutputInvoked || input.currentTool) return false;
	if ((input.toolCount ?? 0) <= 0 || !input.error || !RUNTIME_RATE_LIMIT_PATTERNS.some((pattern) => pattern.test(input.error!))) return false;
	const messages = input.messages ?? [];
	const terminal = messages.at(-1) as { role?: unknown; stopReason?: unknown; errorMessage?: unknown } | undefined;
	if (terminal?.role !== "assistant" || terminal.stopReason !== "error") return false;
	if (typeof terminal.errorMessage !== "string" || terminal.errorMessage.trim() !== input.error.trim()) return false;
	const history = completedToolHistory(messages);
	return history.safe && history.completed > 0;
}
/** Context-overflow signals used to surface a clear input-too-large error. */
const CONTEXT_OVERFLOW_PATTERNS = [
	/context(?: length| window| limit)? (?:exceed|overflow|too long)/i,
	/maximum context length/i,
	/too many tokens/i,
	/token limit/i,
	/context_length_exceeded/i,
	/length_required/i,
	/maximum.*tokens/i,
	/prompt.*too long/i,
	/input.*too long/i,
	/exceeded.*context/i,
	/context.*overflow/i,
];

/** Separates an error from the reply text appended to it; classification reads only the part before it. */
export const ERROR_REPLY_TEXT_SEPARATOR = "\nReply text: ";

/** The part of a child error that a classifier may read: everything before any appended reply text. */
export function errorWithoutReplyText(error: string | undefined): string | undefined {
	return error?.split(ERROR_REPLY_TEXT_SEPARATOR, 1)[0];
}

export function isContextOverflow(fullError: string | undefined): boolean {
	const error = errorWithoutReplyText(fullError);
	if (!error) return false;
	if (TOOL_FAILURE_PREFIX.test(error.trim())) return false;
	return CONTEXT_OVERFLOW_PATTERNS.some((pattern) => pattern.test(error));
}
