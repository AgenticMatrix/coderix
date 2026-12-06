import React, { useMemo, useState } from 'react';
import { ArrowLeft, ChevronDown, ExternalLink, Plus, Search, Trash2, X } from 'lucide-react';
import {
  PROVIDER_CATALOG,
  DEFAULT_MODEL_MAX_CONTEXT,
  getProviderModels,
  getProviderBaseUrl,
  getProviderCurrency,
  toModelConfigs,
  type ProviderConfig,
  type ModelConfig,
} from '../../store/settingsStore.js';
import { PROVIDER_DOCS, providerLabel, ProviderLogo } from './providerMeta.js';
import { testConnection, openExternal } from '../../ipc-client.js';
import { useT } from '../../i18n/index.js';

interface ProviderEditorProps {
  provider: ProviderConfig;
  isNew: boolean;
  onChange: (next: ProviderConfig) => void;
  onBack: () => void;
  onDelete?: () => void;
}

const EMPTY_FIELDS: ModelConfig = {
  name: '',
  temperature: 0.7,
  maxTokens: 65536,
  maxContext: DEFAULT_MODEL_MAX_CONTEXT,
  topP: 1.0,
  cachePrice: 0,
  inputPrice: 0,
  outputPrice: 0,
  currency: 'USD',
};

/** Compact badge text for a detected model's wire protocol. */
const PROTOCOL_SHORT_LABEL: Record<'anthropic' | 'openai', string> = {
  anthropic: 'Anthropic',
  openai: 'OpenAI',
};

/** Full protocol name shown next to the connection test result. */
const PROTOCOL_LABEL: Record<'anthropic' | 'openai', string> = {
  anthropic: 'Anthropic Messages',
  openai: 'OpenAI Chat',
};

// Inline form-control styles (mirrors SettingsView's warm Coderix tokens).
const inputStyle: React.CSSProperties = {
  width: '100%',
  padding: '8px 12px',
  borderRadius: 'var(--radius-md)',
  border: '1px solid var(--color-separator)',
  background: 'var(--color-input-bg)',
  color: 'var(--color-text-primary)',
  fontSize: 'var(--text-sm)',
  fontFamily: 'var(--font-mono)',
  boxSizing: 'border-box',
};
const labelStyle: React.CSSProperties = {
  display: 'block',
  fontSize: 'var(--text-xs)',
  color: 'var(--color-text-secondary)',
  marginBottom: '4px',
  marginTop: '12px',
};

/**
 * Provider-level editor: base URL + API key are shared across the provider's
 * models (edited once here). Below, a dropdown lists the provider's models —
 * pick one to edit its per-model parameters (temperature / … / pricing), hover
 * a row to reveal a delete ×, or add a new model. Changes flow up to the draft
 * immediately via `onChange`; persistence happens via the top-level 保存 button.
 */
export default function ProviderEditor({ provider, isNew, onChange, onBack, onDelete }: ProviderEditorProps) {
  const t = useT();
  const [name, setName] = useState(provider.name);
  const [baseUrl, setBaseUrl] = useState(provider.baseUrl);
  const [apiKey, setApiKey] = useState(provider.apiKey);
  const [protocol, setProtocol] = useState<'anthropic' | 'openai' | undefined>(provider.protocol);
  const [proxy, setProxy] = useState(provider.proxy ?? '');
  const [models, setModels] = useState<ModelConfig[]>(provider.models);
  const [selectedIndex, setSelectedIndex] = useState<number | null>(provider.models.length > 0 ? 0 : null);
  const [fields, setFields] = useState<ModelConfig>(provider.models[0] ?? { ...EMPTY_FIELDS });
  const [open, setOpen] = useState(false);
  const [showKey, setShowKey] = useState(false);
  const [confirmDeleteIndex, setConfirmDeleteIndex] = useState<number | null>(null);
  const [confirmDeleteProvider, setConfirmDeleteProvider] = useState(false);
  const [testState, setTestState] = useState<'idle' | 'testing' | 'done'>('idle');
  const [testOk, setTestOk] = useState<boolean | null>(null);
  const [testMessage, setTestMessage] = useState('');
  const [testModels, setTestModels] = useState<string[]>([]);
  const [testProtocol, setTestProtocol] = useState<'anthropic' | 'openai' | null>(null);
  const [modelSearch, setModelSearch] = useState('');

  const slug = (isNew ? name : provider.name).trim().toLowerCase();
  const selected = selectedIndex !== null ? models[selectedIndex] ?? null : null;
  const adding = selectedIndex === null;

  const filteredTestModels = useMemo(() => {
    const q = modelSearch.trim().toLowerCase();
    if (!q) return testModels;
    return testModels.filter((m) => m.toLowerCase().includes(q));
  }, [testModels, modelSearch]);

  const emit = (next: Partial<ProviderConfig>) => {
    onChange({ ...provider, name: slug, baseUrl, apiKey, proxy: proxy.trim() || undefined, protocol, models, ...next });
  };

  const patchFields = (patch: Partial<ModelConfig>) => {
    setFields((f) => ({ ...f, ...patch }));
    if (selectedIndex !== null) {
      const nextModels = models.map((m, i) => (i === selectedIndex ? { ...m, ...patch } : m));
      setModels(nextModels);
      emit({ models: nextModels });
    }
  };

  const selectModel = (index: number | null) => {
    setSelectedIndex(index);
    setOpen(false);
    setConfirmDeleteIndex(null);
    setFields(index !== null ? models[index] ?? { ...EMPTY_FIELDS } : { ...EMPTY_FIELDS, currency: models[0]?.currency ?? 'USD' });
  };

  const addModel = () => {
    const modelName = fields.name.trim();
    if (!modelName) return;
    const next = [...models, { ...fields, name: modelName }];
    setModels(next);
    emit({ models: next });
    setFields({ ...EMPTY_FIELDS });
    setSelectedIndex(next.length - 1);
  };

  const handleTestConnection = async () => {
    if (!baseUrl.trim()) {
      setTestState('done');
      setTestOk(false);
      setTestMessage(t('provider.needBaseUrl'));
      setTestModels([]);
      setTestProtocol(null);
      setModelSearch('');
      return;
    }
    setTestState('testing');
    setTestOk(null);
    setTestMessage(t('provider.testingConn'));
    setTestModels([]);
    setTestProtocol(null);
    setModelSearch('');
    try {
      const result = await testConnection(baseUrl, apiKey);
      setTestOk(result.ok);
      setTestMessage(result.message);
      setTestModels(result.models ?? []);
      setTestProtocol(result.protocol ?? null);
      // The probe determines the endpoint's real wire protocol; persist it so
      // sends route direct (anthropic) or via the gateway (openai) instead of
      // re-guessing from the URL each time.
      if (result.protocol) {
        setProtocol(result.protocol);
        emit({ protocol: result.protocol });
      }
    } catch (err) {
      setTestOk(false);
      setTestMessage(err instanceof Error ? err.message : String(err));
      setTestModels([]);
    } finally {
      setTestState('done');
    }
  };

  const addDetectedModel = (modelName: string) => {
    if (!modelName || models.some((m) => m.name === modelName)) return;
    const next = [...models, { ...EMPTY_FIELDS, name: modelName, currency: models[0]?.currency ?? 'USD' }];
    setModels(next);
    emit({ models: next });
  };

  const resetTest = () => {
    setTestState('idle');
    setTestOk(null);
    setTestMessage('');
    setTestModels([]);
    setTestProtocol(null);
    setModelSearch('');
  };

  const deleteModel = (index: number) => {
    const next = models.filter((_, i) => i !== index);
    setModels(next);
    emit({ models: next });
    setConfirmDeleteIndex(null);
    if (selectedIndex === index) {
      setSelectedIndex(next.length > 0 ? Math.min(index, next.length - 1) : null);
      setFields(next.length > 0 ? next[Math.min(index, next.length - 1)] : { ...EMPTY_FIELDS });
    } else if (selectedIndex !== null && selectedIndex > index) {
      setSelectedIndex(selectedIndex - 1);
    }
  };

  // Double-click a detected model to toggle it: add when missing, remove it
  // again when it is already in the provider's model list.
  const toggleDetectedModel = (modelName: string) => {
    const existingIndex = models.findIndex((m) => m.name === modelName);
    if (existingIndex >= 0) {
      deleteModel(existingIndex);
    } else {
      addDetectedModel(modelName);
    }
  };

  // New provider: picking a catalog provider auto-fills name + base URL + models.
  const pickCatalogProvider = (key: string) => {
    const isCustom = key === '__custom__';
    setName(isCustom ? '' : key);
    setBaseUrl(isCustom ? '' : getProviderBaseUrl(key));
    const nextModels = isCustom ? [] : toModelConfigs(getProviderModels(key), 65536, getProviderCurrency(key));
    setModels(nextModels);
    setSelectedIndex(nextModels.length > 0 ? 0 : null);
    setFields(nextModels[0] ?? { ...EMPTY_FIELDS });
    emit({
      name: isCustom ? '' : key,
      baseUrl: isCustom ? '' : getProviderBaseUrl(key),
      models: nextModels,
    });
  };

  const docsUrl = PROVIDER_DOCS[slug];

  return (
    <div className="flex h-full flex-col">
      {/* Header */}
      <div className="flex flex-shrink-0 items-center gap-3 border-b border-[var(--color-separator)] px-5 py-3">
        <button
          type="button"
          onClick={onBack}
          title={t('provider.back')}
          className="flex h-7 w-7 items-center justify-center rounded-[var(--radius-sm)] text-[var(--color-text-secondary)] hover:bg-[var(--color-bg-tertiary)] hover:text-[var(--color-text-primary)] transition-colors"
        >
          <ArrowLeft size={16} />
        </button>
        <ProviderLogo provider={slug || 'custom'} size={28} />
        <span className="flex-1 text-base font-semibold">{isNew ? t('provider.add') : providerLabel(provider.name)}</span>
        {!isNew && onDelete && (
          confirmDeleteProvider ? (
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={onDelete}
                className="rounded-[var(--radius-md)] bg-[var(--color-danger)] px-3 py-1 text-xs font-medium text-white"
              >
                {t('provider.deleteConfirm')}
              </button>
              <button
                type="button"
                onClick={() => setConfirmDeleteProvider(false)}
                className="rounded-[var(--radius-md)] border border-[var(--color-separator)] px-3 py-1 text-xs text-[var(--color-text-secondary)]"
              >
                {t('common.cancel')}
              </button>
            </div>
          ) : (
            <button
              type="button"
              onClick={() => setConfirmDeleteProvider(true)}
              title={t('provider.deleteProvider')}
              className="flex h-7 w-7 items-center justify-center rounded-[var(--radius-sm)] text-[var(--color-text-tertiary)] hover:bg-[var(--color-danger-muted)] hover:text-[var(--color-danger)] transition-colors"
            >
              <Trash2 size={16} />
            </button>
          )
        )}
      </div>

      {/* Body */}
      <div className="min-h-0 flex-1 space-y-6 overflow-y-auto px-6 py-6">
        {/* Provider config */}
        <section>
          <div className="flex items-center justify-between">
            <h3 className="text-xs font-semibold uppercase tracking-wider text-[var(--color-text-secondary)]">{t('provider.config')}</h3>
            {docsUrl && (
              <a
                href={docsUrl}
                target="_blank"
                rel="noopener noreferrer"
                onClick={(e) => {
                  // Open in the system browser: the embedded browser panel is
                  // hidden while settings is open, so a panel-open here would
                  // be invisible to the user.
                  e.preventDefault();
                  void openExternal(docsUrl);
                }}
                className="inline-flex items-center gap-1 text-xs text-[var(--color-brand)] hover:underline"
              >
                {t('provider.docs')}
                <ExternalLink size={13} />
              </a>
            )}
          </div>
          <div
            style={{
              padding: '16px',
              borderRadius: 'var(--radius-lg)',
              background: 'var(--color-bg-secondary)',
              border: '1px solid var(--color-separator)',
              marginTop: '8px',
            }}
          >
            {isNew && (
              <>
                <label style={labelStyle}>{t('provider.name')}</label>
                <select
                  value={PROVIDER_CATALOG[slug] ? slug : '__custom__'}
                  onChange={(e) => pickCatalogProvider(e.target.value)}
                  style={inputStyle}
                >
                  {Object.keys(PROVIDER_CATALOG).map((k) => (
                    <option key={k} value={k}>{providerLabel(k)}</option>
                  ))}
                  <option value="__custom__">{t('provider.custom')}</option>
                </select>
                {!PROVIDER_CATALOG[slug] && (
                  <>
                    <label style={labelStyle}>{t('provider.customName')}</label>
                    <input
                      style={inputStyle}
                      value={name}
                      onChange={(e) => {
                        setName(e.target.value);
                        emit({ name: e.target.value.trim().toLowerCase() });
                      }}
                      placeholder={t('provider.customNamePlaceholder')}
                    />
                  </>
                )}
              </>
            )}

            <label style={{ ...labelStyle, marginTop: isNew ? '12px' : '0' }}>{t('provider.baseUrl')}</label>
            <input
              style={inputStyle}
              value={baseUrl}
              onChange={(e) => {
                setBaseUrl(e.target.value);
                // Endpoint changed → the previously probed protocol is stale.
                setProtocol(undefined);
                emit({ baseUrl: e.target.value, protocol: undefined });
                resetTest();
              }}
              placeholder="https://…"
            />

            <label style={labelStyle}>{t('provider.apiKey')}</label>
            <div style={{ display: 'flex', gap: '8px' }}>
              <input
                style={{ ...inputStyle, flex: 1 }}
                type={showKey ? 'text' : 'password'}
                value={apiKey}
                onChange={(e) => {
                  setApiKey(e.target.value);
                  emit({ apiKey: e.target.value });
                  resetTest();
                }}
                placeholder="sk-…"
              />
              <button
                type="button"
                onClick={() => setShowKey((s) => !s)}
                style={{
                  padding: '6px 10px',
                  borderRadius: 'var(--radius-md)',
                  border: '1px solid var(--color-separator)',
                  background: 'var(--color-bg-tertiary)',
                  color: 'var(--color-text-secondary)',
                  cursor: 'pointer',
                  fontSize: 'var(--text-xs)',
                }}
              >
                {showKey ? t('provider.hideKey') : t('provider.showKey')}
              </button>
            </div>

            <label style={labelStyle}>{t('provider.proxy')}</label>
            <input
              style={inputStyle}
              value={proxy}
              onChange={(e) => {
                setProxy(e.target.value);
                emit({ proxy: e.target.value.trim() || undefined });
              }}
              placeholder="http://127.0.0.1:7890"
            />

            <div style={{ marginTop: '14px', display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: '10px' }}>
              <button
                type="button"
                onClick={handleTestConnection}
                disabled={testState === 'testing'}
                style={{
                  padding: '7px 14px',
                  borderRadius: 'var(--radius-md)',
                  border: '1px solid var(--color-separator)',
                  background: 'var(--color-bg-tertiary)',
                  color: 'var(--color-text-secondary)',
                  cursor: testState === 'testing' ? 'default' : 'pointer',
                  fontSize: 'var(--text-xs)',
                  opacity: testState === 'testing' ? 0.6 : 1,
                }}
              >
                {testState === 'testing' ? t('provider.testing') : t('provider.testConn')}
              </button>
              {testMessage && testState === 'done' && (
                <span
                  style={{
                    fontSize: 'var(--text-xs)',
                    color: testOk ? '#22c55e' : 'var(--color-danger)',
                  }}
                >
                  {testMessage}
                </span>
              )}
              {testProtocol && testOk && testState === 'done' && (
                <span style={{ fontSize: 'var(--text-xs)', color: '#22c55e' }}>
                  {t('provider.protocolPrefix', { protocol: PROTOCOL_LABEL[testProtocol] })}
                </span>
              )}
            </div>

            {testModels.length > 0 && (
              <div style={{ marginTop: '14px', display: 'flex', flexDirection: 'column', gap: '8px' }}>
                <div style={{ position: 'relative', display: 'flex', alignItems: 'center' }}>
                  <Search
                    size={14}
                    style={{
                      position: 'absolute',
                      left: 10,
                      color: 'var(--color-text-tertiary)',
                      pointerEvents: 'none',
                    }}
                  />
                  <input
                    style={{ ...inputStyle, paddingLeft: 30 }}
                    value={modelSearch}
                    onChange={(e) => setModelSearch(e.target.value)}
                    placeholder={t('provider.searchModels')}
                    autoComplete="off"
                    spellCheck={false}
                  />
                </div>
                <div style={{ fontSize: 'var(--text-xs)', color: 'var(--color-text-secondary)' }}>
                  {t('provider.detectedModels', { n: testModels.length })}
                </div>
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: '6px', maxHeight: 160, overflowY: 'auto' }}>
                  {filteredTestModels.length === 0 ? (
                    <div style={{ fontSize: 'var(--text-xs)', color: 'var(--color-text-tertiary)' }}>
                      {t('provider.noModelMatch')}
                    </div>
                  ) : (
                    filteredTestModels.map((m) => {
                      const added = models.some((x) => x.name === m);
                      return (
                        <button
                          key={m}
                          type="button"
                          title={added ? t('provider.modelRemoveHint') : t('provider.dblclickAdd')}
                          onDoubleClick={() => toggleDetectedModel(m)}
                          style={{
                            display: 'inline-flex',
                            alignItems: 'center',
                            padding: '4px 10px',
                            borderRadius: '999px',
                            border: `1px solid ${added ? '#2da44e' : 'var(--color-separator)'}`,
                            background: 'var(--color-input-bg)',
                            color: added ? '#2da44e' : 'var(--color-text-primary)',
                            fontSize: 'var(--text-xs)',
                            fontFamily: 'var(--font-mono)',
                            cursor: added ? 'default' : 'pointer',
                            userSelect: 'none',
                          }}
                        >
                          {added ? '✓ ' : ''}
                          {m}
                          {!added && testProtocol && (
                            <span
                              style={{
                                marginLeft: 6,
                                padding: '1px 5px',
                                borderRadius: '999px',
                                background: 'var(--color-bg-tertiary)',
                                color: 'var(--color-text-tertiary)',
                                fontSize: 10,
                              }}
                            >
                              {PROTOCOL_SHORT_LABEL[testProtocol]}
                            </span>
                          )}
                        </button>
                      );
                    })
                  )}
                </div>
              </div>
            )}
          </div>
        </section>

        {/* Models */}
        <section>
          <h3 className="text-xs font-semibold uppercase tracking-wider text-[var(--color-text-secondary)]">{t('provider.models')}</h3>
          <div
            style={{
              padding: '16px',
              borderRadius: 'var(--radius-lg)',
              background: 'var(--color-bg-secondary)',
              border: '1px solid var(--color-separator)',
              marginTop: '8px',
            }}
          >
            <label style={{ ...labelStyle, marginTop: 0 }}>{t('provider.selectModel')}</label>
            <div style={{ position: 'relative' }}>
              <button
                type="button"
                onClick={() => setOpen((o) => !o)}
                style={{
                  ...inputStyle,
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  cursor: 'pointer',
                }}
              >
                <span>{selected?.name ?? (adding ? t('provider.addModelPlaceholder') : '')}</span>
                <ChevronDown size={16} style={{ color: 'var(--color-text-tertiary)' }} />
              </button>
              {open && (
                <div
                  style={{
                    position: 'absolute',
                    top: 'calc(100% + 4px)',
                    left: 0,
                    right: 0,
                    zIndex: 10,
                    background: 'var(--color-input-bg)',
                    border: '1px solid var(--color-separator)',
                    borderRadius: 'var(--radius-md)',
                    boxShadow: 'var(--shadow-lg)',
                    maxHeight: 220,
                    overflowY: 'auto',
                  }}
                >
                  {models.length === 0 ? (
                    <div style={{ padding: '10px 12px', fontSize: 'var(--text-xs)', color: 'var(--color-text-tertiary)' }}>
                      {t('provider.noModels')}
                    </div>
                  ) : (
                    models.map((m, i) => (
                      <div
                        key={`${m.name}-${i}`}
                        onClick={() => selectModel(i)}
                        style={{
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'space-between',
                          padding: '8px 12px',
                          cursor: 'pointer',
                          fontSize: 'var(--text-sm)',
                          background: i === selectedIndex ? 'var(--color-bg-tertiary)' : 'transparent',
                        }}
                      >
                        <span>{m.name}</span>
                        {confirmDeleteIndex === i ? (
                          <span style={{ display: 'inline-flex', gap: '6px' }} onClick={(e) => e.stopPropagation()}>
                            <button
                              type="button"
                              onClick={() => deleteModel(i)}
                              className="text-xs text-[var(--color-danger)]"
                            >
                              {t('common.delete')}
                            </button>
                            <button
                              type="button"
                              onClick={() => setConfirmDeleteIndex(null)}
                              className="text-xs text-[var(--color-text-secondary)]"
                            >
                              {t('common.cancel')}
                            </button>
                          </span>
                        ) : (
                          <button
                            type="button"
                            title={t('common.delete')}
                            onClick={(e) => {
                              e.stopPropagation();
                              setConfirmDeleteIndex(i);
                            }}
                            className="text-[var(--color-text-tertiary)] hover:text-[var(--color-danger)]"
                          >
                            <X size={14} />
                          </button>
                        )}
                      </div>
                    ))
                  )}
                  <button
                    type="button"
                    onClick={() => selectModel(null)}
                    style={{
                      width: '100%',
                      display: 'flex',
                      alignItems: 'center',
                      gap: '6px',
                      padding: '8px 12px',
                      fontSize: 'var(--text-sm)',
                      color: 'var(--color-brand)',
                      borderTop: '1px solid var(--color-separator)',
                      cursor: 'pointer',
                    }}
                  >
                    <Plus size={14} />
                    {t('provider.addModel')}
                  </button>
                </div>
              )}
            </div>

            {adding && (
              <label style={labelStyle}>
                {t('provider.modelName')}
                <input
                  style={{ ...inputStyle, marginTop: '4px' }}
                  value={fields.name}
                  onChange={(e) => patchFields({ name: e.target.value })}
                  placeholder="claude-sonnet-5"
                />
              </label>
            )}

            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr 1fr', gap: '12px' }}>
              <label style={labelStyle}>
                {t('provider.temperature')}
                <input
                  style={{ ...inputStyle, marginTop: '4px' }}
                  type="number"
                  min={0}
                  max={2}
                  step={0.1}
                  value={fields.temperature}
                  onChange={(e) => patchFields({ temperature: parseFloat(e.target.value) || 0 })}
                />
              </label>
              <label style={labelStyle}>
                {t('provider.maxTokens')}
                <input
                  style={{ ...inputStyle, marginTop: '4px' }}
                  type="number"
                  min={1}
                  max={65536}
                  step={1}
                  value={fields.maxTokens}
                  onChange={(e) => patchFields({ maxTokens: parseInt(e.target.value) || 65536 })}
                />
              </label>
              <label style={labelStyle}>
                {t('provider.topP')}
                <input
                  style={{ ...inputStyle, marginTop: '4px' }}
                  type="number"
                  min={0}
                  max={1}
                  step={0.05}
                  value={fields.topP}
                  onChange={(e) => patchFields({ topP: parseFloat(e.target.value) || 1 })}
                />
              </label>
            </div>

            <label style={labelStyle}>
              {t('provider.maxContext')}
              <input
                style={{ ...inputStyle, marginTop: '4px' }}
                type="number"
                min={1}
                step={1000}
                value={fields.maxContext}
                onChange={(e) => patchFields({ maxContext: parseInt(e.target.value) || DEFAULT_MODEL_MAX_CONTEXT })}
              />
            </label>
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: '6px', marginTop: '8px' }}>
              {[
                { label: '128K', value: 128 * 1024 },
                { label: '256K', value: 256 * 1024 },
                { label: '512K', value: 512 * 1024 },
                { label: '1M', value: 1024 * 1024 },
              ].map((c) => (
                <span
                  key={c.label}
                  onClick={() => patchFields({ maxContext: c.value })}
                  style={{
                    padding: '4px 10px',
                    borderRadius: '999px',
                    border: '1px solid var(--color-separator)',
                    background: fields.maxContext === c.value ? 'var(--color-brand)' : 'var(--color-input-bg)',
                    color: fields.maxContext === c.value ? '#fff' : 'var(--color-text-primary)',
                    fontSize: 'var(--text-xs)',
                    fontFamily: 'var(--font-mono)',
                    cursor: 'pointer',
                    userSelect: 'none',
                  }}
                >
                  {c.label}
                </span>
              ))}
            </div>

            <div style={{ marginTop: '12px', fontSize: 'var(--text-xs)', color: 'var(--color-text-secondary)', fontWeight: 600 }}>
              {t('provider.pricing')}
            </div>
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr 1fr', gap: '12px' }}>
              <label style={labelStyle}>
                {t('provider.cache')}
                <input
                  style={{ ...inputStyle, marginTop: '4px' }}
                  type="number"
                  min={0}
                  step={0.01}
                  value={fields.cachePrice}
                  onChange={(e) => patchFields({ cachePrice: parseFloat(e.target.value) || 0 })}
                />
              </label>
              <label style={labelStyle}>
                {t('provider.input')}
                <input
                  style={{ ...inputStyle, marginTop: '4px' }}
                  type="number"
                  min={0}
                  step={0.01}
                  value={fields.inputPrice}
                  onChange={(e) => patchFields({ inputPrice: parseFloat(e.target.value) || 0 })}
                />
              </label>
              <label style={labelStyle}>
                {t('provider.output')}
                <input
                  style={{ ...inputStyle, marginTop: '4px' }}
                  type="number"
                  min={0}
                  step={0.01}
                  value={fields.outputPrice}
                  onChange={(e) => patchFields({ outputPrice: parseFloat(e.target.value) || 0 })}
                />
              </label>
            </div>
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr 1fr', gap: '12px' }}>
              <label style={labelStyle}>
                {t('provider.currency')}
                <select
                  style={{ ...inputStyle, marginTop: '4px' }}
                  value={fields.currency ?? 'USD'}
                  onChange={(e) => patchFields({ currency: e.target.value })}
                >
                  {['USD', 'CNY', 'EUR', 'GBP', 'JPY', 'KRW'].map((c) => (
                    <option key={c} value={c}>{c}</option>
                  ))}
                </select>
              </label>
            </div>

            {adding && (
              <button
                type="button"
                onClick={addModel}
                disabled={!fields.name.trim()}
                style={{
                  marginTop: '16px',
                  width: '100%',
                  padding: '8px 16px',
                  borderRadius: 'var(--radius-md)',
                  background: 'var(--color-brand)',
                  color: '#fff',
                  border: 'none',
                  cursor: 'pointer',
                  fontSize: 'var(--text-sm)',
                  fontWeight: 500,
                  opacity: fields.name.trim() ? 1 : 0.5,
                }}
              >
                {t('provider.addModelBtn')}
              </button>
            )}
          </div>
        </section>
      </div>
    </div>
  );
}

ProviderEditor.displayName = 'ProviderEditor';
