import React from 'react';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import { PLUGINS, activePlugins, enabledTools, featuresFor, runConfigFromEnv } from '../../server/config';
import { rateLimitConfigFromEnv } from '../../server/rateLimit';
import { toolDefinitions } from '../../server/tools/registry';
import { AppConfigProvider, SAFE_FEATURES, parseFeatures, type AppFeatures } from '../../src/lib/appConfig';
import TopBar from '../../src/components/TopBar';
import AgentPanel from '../../src/components/AgentPanel';
import { emptyMemory } from '../../src/lib/memory';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe('server configurations (item 3)', () => {
  it('picks the configuration from WAYFOUND_CONFIG, else from NODE_ENV', () => {
    expect(runConfigFromEnv({ WAYFOUND_CONFIG: 'eval' } as any)).toBe('eval');
    expect(runConfigFromEnv({ NODE_ENV: 'production' } as any)).toBe('online');
    expect(runConfigFromEnv({} as any)).toBe('demo');
    expect(() => runConfigFromEnv({ WAYFOUND_CONFIG: 'prod' } as any)).toThrow(/online, demo or eval/);
  });

  it('online: user-facing features only, library used without a toggle, strict limits', () => {
    expect(featuresFor('online')).toEqual({
      libraryToggle: false,
      libraryInPrompts: true,
      compareMode: false,
      agentPanelTabs: ['preferences'],
      traceRoute: false,
      strictRateLimit: true,
      googleMaps: true,
    });
  });

  it('demo: everything on, no default caps', () => {
    expect(featuresFor('demo')).toEqual({
      libraryToggle: true,
      libraryInPrompts: true,
      compareMode: true,
      agentPanelTabs: ['lessons', 'preferences', 'trace'],
      traceRoute: true,
      strictRateLimit: false,
      googleMaps: true,
    });
    expect(featuresFor('eval').googleMaps).toBe(false); // Google results may not be recorded
  });

  it('every tool the model is sent belongs to a plugin, in every configuration', () => {
    for (const c of ['online', 'demo', 'eval'] as const) {
      expect([...enabledTools(c)].sort()).toEqual(toolDefinitions.map(d => (d as any).function.name).sort());
    }
    expect(new Set(PLUGINS.map(p => p.name)).size).toBe(PLUGINS.length);
    expect(activePlugins('eval').map(p => p.name)).not.toContain('developer-views');
  });

  it('rate limits: strict defaults online, off locally unless set', () => {
    vi.stubEnv('RATE_LIMIT_PER_IP_DAILY', '');
    vi.stubEnv('RATE_LIMIT_GLOBAL_DAILY', '');
    expect(rateLimitConfigFromEnv(true)).toMatchObject({ perIpDaily: 60, globalDaily: 900 });
    expect(rateLimitConfigFromEnv(false)).toMatchObject({ perIpDaily: 0, globalDaily: 0 });
    vi.stubEnv('RATE_LIMIT_PER_IP_DAILY', '5');
    expect(rateLimitConfigFromEnv(false).perIpDaily).toBe(5);
  });
});

const topBar = (features?: AppFeatures) =>
  render(
    <AppConfigProvider initial={features}>
      <TopBar itinerary={null} libraryOn onToggleLibrary={() => {}} panelOpen={false} onTogglePanel={() => {}} />
    </AppConfigProvider>,
  );

describe('client follows the configuration', () => {
  it('online hides the library toggle and compare link, keeps the panel button', () => {
    topBar(parseFeatures({ features: featuresFor('online') })!);
    expect(screen.queryByTestId('library-toggle')).toBeNull();
    expect(screen.queryByTestId('compare-link')).toBeNull();
    expect(screen.getByTestId('agent-panel-toggle')).toBeTruthy();
  });

  it('demo shows all three', () => {
    topBar(parseFeatures({ features: featuresFor('demo') })!);
    for (const id of ['library-toggle', 'compare-link', 'agent-panel-toggle']) expect(screen.getByTestId(id)).toBeTruthy();
  });

  it('before /api/config answers (or if it fails) only user-facing controls show', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('offline')));
    topBar();
    expect(screen.queryByTestId('library-toggle')).toBeNull();
    expect(screen.queryByTestId('compare-link')).toBeNull();
    await waitFor(() => expect(fetch).toHaveBeenCalled());
    expect(screen.queryByTestId('library-toggle')).toBeNull();
  });

  it('switches to what /api/config says', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, json: async () => ({ config: 'demo', features: featuresFor('demo') }) }));
    topBar();
    await waitFor(() => expect(screen.getByTestId('library-toggle')).toBeTruthy());
  });

  it('online agent panel has only the preferences tab, even when asked for lessons', () => {
    render(
      <AppConfigProvider initial={SAFE_FEATURES}>
        <AgentPanel onClose={() => {}} memory={emptyMemory()} onClearMemory={() => {}} tab="lessons" />
      </AppConfigProvider>,
    );
    expect(screen.queryByTestId('panel-tab-lessons')).toBeNull();
    expect(screen.queryByTestId('panel-tab-trace')).toBeNull();
    expect(screen.getByTestId('panel-tab-preferences').getAttribute('aria-selected')).toBe('true');
  });
});
