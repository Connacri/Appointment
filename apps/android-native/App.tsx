import { useColorScheme, View, Text, StatusBar, StyleSheet } from 'react-native';
import { SafeAreaProvider, SafeAreaView } from 'react-native-safe-area-context';

function App() {
  const isDarkMode = useColorScheme() === 'dark';
  const runtime = globalThis as typeof globalThis & { HermesInternal?: unknown };
  const hermesEnabled = runtime.HermesInternal !== undefined;

  const palette = isDarkMode
    ? { background: '#101828', foreground: '#F9FAFB', secondary: '#D0D5DD', accent: '#6CE9A6' }
    : { background: '#F8FAFC', foreground: '#101828', secondary: '#475467', accent: '#067647' };

  return (
    <SafeAreaProvider>
      <StatusBar barStyle={isDarkMode ? 'light-content' : 'dark-content'} />
      <SafeAreaView style={[styles.safeArea, { backgroundColor: palette.background }]}>
        <View
          testID="appointment-native-bootstrap-ready"
          accessibilityLabel="appointment-native-bootstrap-ready"
          style={styles.content}
        >
          <Text accessibilityRole="header" style={[styles.title, { color: palette.foreground }]}>
            Appointment PMS
          </Text>
          <Text style={[styles.subtitle, { color: palette.secondary }]}>
            Android native runtime
          </Text>
          <View style={styles.status}>
            <View style={[styles.indicator, { backgroundColor: hermesEnabled ? palette.accent : '#D92D20' }]} />
            <Text
              accessibilityLabel={hermesEnabled ? 'Hermes runtime active' : 'Hermes runtime unavailable'}
              style={[styles.statusText, { color: palette.foreground }]}
            >
              {hermesEnabled ? 'Hermes runtime active' : 'Hermes runtime unavailable'}
            </Text>
          </View>
        </View>
      </SafeAreaView>
    </SafeAreaProvider>
  );
}

const styles = StyleSheet.create({
  safeArea: { flex: 1 },
  content: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 24,
    paddingVertical: 32,
  },
  title: { fontSize: 28, fontWeight: '700', textAlign: 'center' },
  subtitle: { marginTop: 8, fontSize: 16, textAlign: 'center' },
  status: {
    marginTop: 32,
    minHeight: 48,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 16,
    borderRadius: 12,
    backgroundColor: 'rgba(16, 185, 129, 0.08)',
  },
  indicator: { width: 10, height: 10, borderRadius: 5, marginEnd: 10 },
  statusText: { fontSize: 14, fontWeight: '600' },
});

export default App;
