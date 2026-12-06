import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import { Image, type ImageErrorEventData, type ImageLoadEventData } from 'expo-image';

const SERVER_HOST = Platform.OS === 'android' ? '10.0.2.2' : '127.0.0.1';
const SERVER_BASE = `http://${SERVER_HOST}:4567`;

type ServerStats = {
  totalRequests: number;
  inFlightRequests: number;
  abortedRequests: number;
  completedRequests: number;
  totalBytesSent: number;
  rangeHeaderCount: number;
  conditionalHeaderCount: number;
  imageByteLength: number;
};

type ClientCounters = {
  imageRenders: number;
  loadStart: number;
  progress: number;
  load: number;
  display: number;
  error: number;
  lastCacheType: string | null;
  firstLoadMs: number | null;
};

const EMPTY_CLIENT: ClientCounters = {
  imageRenders: 0,
  loadStart: 0,
  progress: 0,
  load: 0,
  display: 0,
  error: 0,
  lastCacheType: null,
  firstLoadMs: null,
};

type MemoImageProps = {
  uri: string | null;
  allowDownscaling: boolean;
  onRender: () => void;
  onLoadStart: () => void;
  onProgress: () => void;
  onLoad: (e: ImageLoadEventData) => void;
  onDisplay: () => void;
  onError: (e: ImageErrorEventData) => void;
};

/**
 * Memoized child Image using flex: 1 so changing the parent View's height
 * updates only native bounds (bounds.didSet) without re-rendering <Image>
 * or committing any React props update to <Image>.
 */
const MemoFillImage = React.memo(function MemoFillImage({
  uri,
  allowDownscaling,
  onRender,
  onLoadStart,
  onProgress,
  onLoad,
  onDisplay,
  onError,
}: MemoImageProps) {
  onRender();
  return (
    <Image
      testID="target-image"
      source={uri ? { uri } : null}
      recyclingKey={uri ?? 'empty'}
      allowDownscaling={allowDownscaling}
      contentFit="cover"
      style={styles.fillImage}
      onLoadStart={onLoadStart}
      onProgress={onProgress}
      onLoad={onLoad}
      onDisplay={onDisplay}
      onError={onError}
    />
  );
});

export default function App() {
  const [scenarioLabel, setScenarioLabel] = useState('Idle');
  const [phase, setPhase] = useState<'idle' | 'running' | 'done'>('idle');
  const [uri, setUri] = useState<string | null>(null);
  const [allowDownscaling, setAllowDownscaling] = useState(true);
  const [containerHeight, setContainerHeight] = useState(200);
  const [resizeCount, setResizeCount] = useState(0);
  const [client, setClient] = useState<ClientCounters>(EMPTY_CLIENT);
  const [serverStats, setServerStats] = useState<ServerStats | null>(null);
  const [midLoopSnapshot, setMidLoopSnapshot] = useState<string | null>(null);

  const runSeq = useRef(0);
  const startedAt = useRef(0);
  const timers = useRef<ReturnType<typeof setTimeout>[]>([]);
  const intervalRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const warmUriRef = useRef<string | null>(null);
  const clientRef = useRef<ClientCounters>(EMPTY_CLIENT);

  const stopTimers = useCallback(() => {
    for (const t of timers.current) clearTimeout(t);
    timers.current = [];
    if (intervalRef.current) {
      clearInterval(intervalRef.current);
      intervalRef.current = null;
    }
  }, []);

  useEffect(() => stopTimers, [stopTimers]);

  const fetchStats = useCallback(async (): Promise<ServerStats | null> => {
    try {
      const res = await fetch(`${SERVER_BASE}/stats`);
      const json = (await res.json()) as ServerStats;
      setServerStats(json);
      return json;
    } catch {
      return null;
    }
  }, []);

  const resetServer = useCallback(async () => {
    try {
      await fetch(`${SERVER_BASE}/reset`, { method: 'POST' });
    } catch {
      // ignore
    }
  }, []);

  const resetCounters = useCallback(() => {
    clientRef.current = { ...EMPTY_CLIENT };
    setClient({ ...EMPTY_CLIENT });
    setResizeCount(0);
    setMidLoopSnapshot(null);
    setServerStats(null);
  }, []);

  const onImageRender = useCallback(() => {
    clientRef.current = {
      ...clientRef.current,
      imageRenders: clientRef.current.imageRenders + 1,
    };
  }, []);

  const onLoadStart = useCallback(() => {
    clientRef.current = {
      ...clientRef.current,
      loadStart: clientRef.current.loadStart + 1,
    };
    setClient({ ...clientRef.current });
  }, []);

  const onProgress = useCallback(() => {
    clientRef.current = {
      ...clientRef.current,
      progress: clientRef.current.progress + 1,
    };
  }, []);

  const onLoad = useCallback((event: ImageLoadEventData) => {
    const elapsed = startedAt.current > 0 ? Date.now() - startedAt.current : null;
    clientRef.current = {
      ...clientRef.current,
      load: clientRef.current.load + 1,
      lastCacheType: event.cacheType,
      firstLoadMs: clientRef.current.firstLoadMs ?? elapsed,
    };
    setClient({ ...clientRef.current });
  }, []);

  const onDisplay = useCallback(() => {
    clientRef.current = {
      ...clientRef.current,
      display: clientRef.current.display + 1,
    };
    setClient({ ...clientRef.current });
  }, []);

  const onError = useCallback((_e: ImageErrorEventData) => {
    clientRef.current = {
      ...clientRef.current,
      error: clientRef.current.error + 1,
    };
    setClient({ ...clientRef.current });
  }, []);

  const beginColdRun = useCallback(
    async (
      label: string,
      opts: {
        allowDownscaling: boolean;
        initialHeight: number;
        delayMs?: number;
        resizeSchedule?: { intervalMs: number; steps: number; heightAt: (step: number) => number };
      }
    ) => {
      stopTimers();
      setPhase('running');
      setScenarioLabel(label);
      setUri(null);
      await Image.clearDiskCache();
      await Image.clearMemoryCache();
      await resetServer();
      resetCounters();

      setAllowDownscaling(opts.allowDownscaling);
      setContainerHeight(opts.initialHeight);

      // Give React one tick to mount the cleared state before starting the run.
      const startTimer = setTimeout(() => {
        runSeq.current += 1;
        const nextUri = `${SERVER_BASE}/image.png?run=${runSeq.current}&delayMs=${opts.delayMs ?? 750}`;
        warmUriRef.current = nextUri;
        startedAt.current = Date.now();
        setUri(nextUri);

        if (opts.resizeSchedule) {
          const { intervalMs, steps, heightAt } = opts.resizeSchedule;
          let step = 0;
          intervalRef.current = setInterval(() => {
            step += 1;
            setContainerHeight(heightAt(step));
            setResizeCount(step);

            // Capture mid-loop snapshot right before the loop ends.
            if (step === Math.max(1, steps - 2)) {
              void fetchStats().then((st) => {
                const c = clientRef.current;
                setMidLoopSnapshot(
                  `mid-loop (step ${step}/${steps}): onLoadStart=${c.loadStart}, onLoad=${c.load}, onDisplay=${c.display}, onError=${c.error}, serverGETs=${st?.totalRequests ?? '?'}, aborted=${st?.abortedRequests ?? '?'}, completed=${st?.completedRequests ?? '?'}, rangeHdrs=${st?.rangeHeaderCount ?? '?'}, bytesSent=${st?.totalBytesSent ?? '?'}`
                );
              });
            }

            if (step >= steps) {
              if (intervalRef.current) {
                clearInterval(intervalRef.current);
                intervalRef.current = null;
              }
              const doneTimer = setTimeout(() => {
                void fetchStats().finally(() => {
                  setClient({ ...clientRef.current });
                  setPhase('done');
                });
              }, (opts.delayMs ?? 750) + 500);
              timers.current.push(doneTimer);
            }
          }, intervalMs);
        } else {
          const doneTimer = setTimeout(() => {
            void fetchStats().finally(() => {
              setClient({ ...clientRef.current });
              setPhase('done');
            });
          }, (opts.delayMs ?? 750) + 500);
          timers.current.push(doneTimer);
        }
      }, 100);
      timers.current.push(startTimer);
    },
    [fetchStats, resetCounters, resetServer, stopTimers]
  );

  const runWarmResize = useCallback(
    async (
      label: string,
      opts: { initialHeight: number; steps: number; intervalMs: number; heightAt: (step: number) => number }
    ) => {
      stopTimers();
      setPhase('running');
      setScenarioLabel(`${label} (warming cache...)`);
      setUri(null);
      await Image.clearDiskCache();
      await Image.clearMemoryCache();
      await resetServer();
      resetCounters();
      setAllowDownscaling(true);
      setContainerHeight(opts.initialHeight);

      const t1 = setTimeout(() => {
        runSeq.current += 1;
        const warmUrl = `${SERVER_BASE}/image.png?run=${runSeq.current}&delayMs=200`;
        startedAt.current = Date.now();
        setUri(warmUrl);

        // Wait for initial load to finish and warm disk cache, then reset counters & resize.
        const t2 = setTimeout(() => {
          void resetServer().then(() => {
            setScenarioLabel(`${label} (cache warm, resizing...)`);
            clientRef.current = { ...EMPTY_CLIENT };
            setClient({ ...EMPTY_CLIENT });
            setResizeCount(0);
            startedAt.current = Date.now();

            let step = 0;
            intervalRef.current = setInterval(() => {
              step += 1;
              setContainerHeight(opts.heightAt(step));
              setResizeCount(step);
              if (step >= opts.steps) {
                if (intervalRef.current) {
                  clearInterval(intervalRef.current);
                  intervalRef.current = null;
                }
                const t3 = setTimeout(() => {
                  void fetchStats().finally(() => {
                    setClient({ ...clientRef.current });
                    setPhase('done');
                  });
                }, 600);
                timers.current.push(t3);
              }
            }, opts.intervalMs);
          });
        }, 900);
        timers.current.push(t2);
      }, 100);
      timers.current.push(t1);
    },
    [fetchStats, resetCounters, resetServer, stopTimers]
  );

  return (
    <View style={styles.root}>
      <ScrollView contentContainerStyle={styles.content}>
        <Text style={styles.title}>expo-image Resize Reload Repro</Text>

        <View style={[styles.imageFrame, { height: containerHeight }]}>
          <MemoFillImage
            uri={uri}
            allowDownscaling={allowDownscaling}
            onRender={onImageRender}
            onLoadStart={onLoadStart}
            onProgress={onProgress}
            onLoad={onLoad}
            onDisplay={onDisplay}
            onError={onError}
          />
        </View>

        <View style={styles.statsBox} testID="stats-box">
          <Text style={styles.statLine} testID="scenario-status">
            Scenario: {scenarioLabel} [{phase}]
          </Text>
          <Text style={styles.statLine} testID="size-stats">
            Height: {containerHeight}px | Resizes: {resizeCount} | Image renders: {client.imageRenders} | allowDownscaling: {String(allowDownscaling)}
          </Text>
          <Text style={styles.statLine} testID="client-stats">
            Client: onLoadStart={client.loadStart} onLoad={client.load} onDisplay={client.display} onError={client.error} cacheType={client.lastCacheType ?? 'n/a'} firstLoadMs={client.firstLoadMs ?? 'pending'}
          </Text>
          <Text style={styles.statLine} testID="server-stats">
            Server:{' '}
            {serverStats
              ? `GETs=${serverStats.totalRequests} aborted=${serverStats.abortedRequests} completed=${serverStats.completedRequests} inFlight=${serverStats.inFlightRequests} rangeHdrs=${serverStats.rangeHeaderCount} bytesSent=${serverStats.totalBytesSent}/${serverStats.imageByteLength}`
              : 'waiting...'}
          </Text>
          {midLoopSnapshot ? (
            <Text style={styles.midLine} testID="mid-loop-stats">
              {midLoopSnapshot}
            </Text>
          ) : null}
        </View>

        <View style={styles.buttons}>
          <Pressable
            testID="btn-control"
            style={styles.button}
            onPress={() =>
              void beginColdRun('1. Control (static, cold disk)', {
                allowDownscaling: true,
                initialHeight: 200,
                delayMs: 750,
              })
            }>
            <Text style={styles.buttonText}>1. Control (static, cold)</Text>
          </Pressable>

          <Pressable
            testID="btn-1px-loop"
            style={styles.button}
            onPress={() =>
              void beginColdRun('2. 1px loop (200<->201 every 120ms x 25, cold disk)', {
                allowDownscaling: true,
                initialHeight: 200,
                delayMs: 750,
                resizeSchedule: {
                  intervalMs: 120,
                  steps: 25,
                  heightAt: (s) => (s % 2 === 1 ? 201 : 200),
                },
              })
            }>
            <Text style={styles.buttonText}>2. 1px resize loop (cold, default)</Text>
          </Pressable>

          <Pressable
            testID="btn-1px-no-downscale"
            style={styles.button}
            onPress={() =>
              void beginColdRun('3. 1px loop (allowDownscaling=false, cold disk)', {
                allowDownscaling: false,
                initialHeight: 200,
                delayMs: 750,
                resizeSchedule: {
                  intervalMs: 120,
                  steps: 25,
                  heightAt: (s) => (s % 2 === 1 ? 201 : 200),
                },
              })
            }>
            <Text style={styles.buttonText}>3. 1px resize loop (allowDownscaling=false)</Text>
          </Pressable>

          <Pressable
            testID="btn-keyboard-cold"
            style={styles.button}
            onPress={() =>
              void beginColdRun('4. Keyboard-like shrink (260->170, 18x50ms, cold disk)', {
                allowDownscaling: true,
                initialHeight: 260,
                delayMs: 750,
                resizeSchedule: {
                  intervalMs: 50,
                  steps: 18,
                  heightAt: (s) => 260 - s * 5,
                },
              })
            }>
            <Text style={styles.buttonText}>4. Keyboard-like 18-step shrink (cold)</Text>
          </Pressable>

          <Pressable
            testID="btn-warm-shrink"
            style={[styles.button, styles.secondaryButton]}
            onPress={() =>
              void runWarmResize('5a. Warm disk cache shrink (260->200)', {
                initialHeight: 260,
                steps: 12,
                intervalMs: 80,
                heightAt: (s) => 260 - s * 5,
              })
            }>
            <Text style={styles.buttonText}>5a. Warm disk cache: shrink 260-&gt;200</Text>
          </Pressable>

          <Pressable
            testID="btn-warm-grow"
            style={[styles.button, styles.secondaryButton]}
            onPress={() =>
              void runWarmResize('5b. Warm disk cache grow (280->380)', {
                initialHeight: 280,
                steps: 10,
                intervalMs: 80,
                heightAt: (s) => 280 + s * 10,
              })
            }>
            <Text style={styles.buttonText}>5b. Warm disk cache: grow 280-&gt;380</Text>
          </Pressable>

          <Pressable
            testID="btn-refresh-stats"
            style={[styles.button, styles.tertiaryButton]}
            onPress={() => void fetchStats()}>
            <Text style={styles.buttonText}>Refresh server stats</Text>
          </Pressable>
        </View>
      </ScrollView>
    </View>
  );
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
    backgroundColor: '#f5f6f8',
    paddingTop: 48,
  },
  content: {
    padding: 20,
    gap: 14,
    alignItems: 'center',
  },
  title: {
    fontSize: 20,
    fontWeight: '700',
    color: '#111',
  },
  imageFrame: {
    width: 280,
    backgroundColor: '#d0d5dd',
    borderWidth: 2,
    borderColor: '#475467',
    overflow: 'hidden',
  },
  fillImage: {
    flex: 1,
    width: '100%',
    height: '100%',
  },
  statsBox: {
    width: '100%',
    maxWidth: 640,
    backgroundColor: '#fff',
    borderRadius: 10,
    padding: 12,
    borderWidth: 1,
    borderColor: '#d0d5dd',
    gap: 6,
  },
  statLine: {
    fontSize: 13,
    color: '#1d2939',
    fontVariant: ['tabular-nums'],
  },
  midLine: {
    fontSize: 12,
    color: '#b42318',
    fontWeight: '600',
    fontVariant: ['tabular-nums'],
  },
  buttons: {
    width: '100%',
    maxWidth: 420,
    gap: 8,
  },
  button: {
    backgroundColor: '#155eef',
    paddingVertical: 11,
    paddingHorizontal: 14,
    borderRadius: 8,
    alignItems: 'center',
  },
  secondaryButton: {
    backgroundColor: '#0e7490',
  },
  tertiaryButton: {
    backgroundColor: '#475467',
  },
  buttonText: {
    color: '#fff',
    fontSize: 14,
    fontWeight: '600',
  },
});
