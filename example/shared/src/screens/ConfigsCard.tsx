import React, {useEffect, useMemo, useRef, useState} from 'react';
import {StyleSheet, Text, View, type LayoutChangeEvent} from 'react-native';
import {configs} from '@amplytools/react-native-amply-sdk';

import {Space, Theme} from '../theme';
import {useSample} from '../SampleProvider';
import {
  describeDefaultsRevision,
  describeGet,
  describeTyped,
  parsePaths,
  probeLogLine,
  probePath,
  readConfigRows,
  type ConfigRow,
  type PathProbe,
} from '../configsProbe';
import {Caption, Card, Field, KeyRow, Mono, Pill, SectionHeader, Separator} from '../ui/primitives';

/**
 * Configs — SAMPLE_APP_SPEC.md §3.2. What the SDK would answer right now, re-read on every
 * configs listener call (and when the SDK comes up): there is no other signal, and polling would
 * hide whether the listener fires at all.
 *
 * There is deliberately no "end preview" button: the SDK has no such call, and a preview lasts
 * until the app process ends. The preview line says so instead.
 */
export function ConfigsCard({
  onLayout,
}: {
  onLayout?: (event: LayoutChangeEvent) => void;
}): React.JSX.Element {
  const {configsUpdate, configsProjectRevision, configPaths, setConfigPaths, status} = useSample();

  // Re-read on the listener call. `status` too: reads answer "absent" before initialize, and the
  // card must not keep showing that once the SDK is up.
  const rows = useMemo(
    () => readConfigRows(configs),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [configsUpdate, status],
  );
  const probes = useMemo(
    () => parsePaths(configPaths).map(path => probePath(configs, path)),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [configPaths, configsUpdate, status],
  );

  // One line per path whenever the answers change, so a harness can tail the log.
  const lastLogged = useRef('');
  useEffect(() => {
    const lines = probes.map(probeLogLine);
    const joined = lines.join('\n');
    if (joined !== lastLogged.current) {
      lastLogged.current = joined;
      // eslint-disable-next-line no-console
      lines.forEach(line => console.log(line));
    }
  }, [probes]);

  const defaultsRevision = useMemo(
    () => configs.defaultsRevision(),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [status],
  );

  const previewing = rows.filter(row => row.preview).map(row => row.key);
  const [draftPaths, setDraftPaths] = useState(configPaths);
  useEffect(() => setDraftPaths(configPaths), [configPaths]);

  return (
    <Card onLayout={onLayout}>
      <SectionHeader title="Configs" />

      <View testID="amply.inspect.configs.updated" style={styles.updated}>
        <Pill
          text={`listener ×${configsUpdate?.count ?? 0}`}
          colour={configsUpdate ? Theme.green : Theme.grey}
        />
        <Text style={styles.updatedText} numberOfLines={2}>
          {configsUpdate
            ? `updated ${clock(configsUpdate.atMs)} · ${configsUpdate.keys.join(', ') || '(no keys)'}`
            : 'waiting for the first update'}
        </Text>
      </View>
      <Mono size={11} color={Theme.tertiaryLabel}>
        {`project revision ${configsProjectRevision ?? '—'}`}
      </Mono>
      <Mono size={11} color={defaultsRevision === null ? Theme.tertiaryLabel : Theme.label}>
        {`defaults rev ${describeDefaultsRevision(defaultsRevision)}`}
      </Mono>

      <View testID="amply.inspect.configs.list" style={styles.list}>
        {rows.length === 0 ? (
          <Text style={styles.note}>No configs on this device.</Text>
        ) : (
          rows.map(row => <ConfigRowView key={row.key} row={row} />)
        )}
      </View>

      {previewing.length > 0 ? (
        <Text testID="amply.inspect.configs.preview" style={[styles.note, {color: Theme.orange}]}>
          {`Showing the draft of ${previewing.join(', ')} — a preview lasts until the app process ends. Restart the app to return to the published value.`}
        </Text>
      ) : null}

      <Separator />
      <Caption>Path probe</Caption>
      <Field
        testID="amply.inspect.configs.path"
        value={draftPaths}
        onChangeText={setDraftPaths}
        placeholder="paywall.title, paywall.items.0"
        mono
        // Committed when editing ends, not per keystroke: every commit is persisted and logged.
        onCommit={() => setConfigPaths(draftPaths)}
      />
      <View testID="amply.inspect.configs.probe" style={styles.probes}>
        {probes.length === 0 ? (
          <Text style={styles.note}>Type comma-separated paths to read them through every getter.</Text>
        ) : (
          probes.map(probe => <ProbeView key={probe.path} probe={probe} />)
        )}
      </View>
    </Card>
  );
}

function ConfigRowView({row}: {row: ConfigRow}): React.JSX.Element {
  return (
    <View testID={`amply.inspect.configs.row.${row.key}`} style={styles.row}>
      <View style={styles.rowHeader}>
        <Text style={styles.key} numberOfLines={1}>
          {row.key}
        </Text>
        <Pill text={row.type} colour={Theme.teal} />
        <Pill text={row.revision === null ? 'rev —' : `rev ${row.revision}`} colour={Theme.slate} />
        {row.preview ? <Pill text="PREVIEW" colour={Theme.orange} /> : null}
        {row.builtIn ? <Pill text="BUILT-IN" colour={Theme.purple} /> : null}
      </View>
      <Mono size={12} numberOfLines={3}>
        {row.json}
      </Mono>
    </View>
  );
}

function ProbeView({probe}: {probe: PathProbe}): React.JSX.Element {
  return (
    <View style={styles.probe}>
      <Mono size={12}>{probe.path}</Mono>
      <KeyRow label="get" value={describeGet(probe)} keyWidth={84} lines={2} />
      <KeyRow label="has" value={String(probe.has)} keyWidth={84} lines={1} />
      <KeyRow label="getString" value={describeTyped(probe.string)} keyWidth={84} lines={1} />
      <KeyRow label="getNumber" value={describeTyped(probe.number)} keyWidth={84} lines={1} />
      <KeyRow label="getBool" value={describeTyped(probe.bool)} keyWidth={84} lines={1} />
    </View>
  );
}

function clock(ms: number): string {
  const date = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

const styles = StyleSheet.create({
  updated: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: Space.sm,
  },
  updatedText: {
    flex: 1,
    color: Theme.secondaryLabel,
    fontSize: 12,
  },
  list: {
    gap: Space.sm,
  },
  row: {
    backgroundColor: Theme.sunken,
    borderRadius: 8,
    paddingVertical: Space.sm,
    paddingHorizontal: Space.md,
    gap: Space.xs,
  },
  rowHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: Space.xs,
  },
  key: {
    color: Theme.label,
    fontSize: 14,
    fontWeight: '600',
    flexShrink: 1,
  },
  probes: {
    gap: Space.sm,
  },
  probe: {
    backgroundColor: Theme.sunken,
    borderRadius: 8,
    paddingVertical: Space.sm,
    paddingHorizontal: Space.md,
    gap: 2,
  },
  note: {
    color: Theme.tertiaryLabel,
    fontSize: 12,
  },
});
