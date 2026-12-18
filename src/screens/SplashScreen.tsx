import React, { useEffect, useRef, useCallback } from 'react';
import { View, Text, StyleSheet, Animated } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { AppBackground } from '../components/common/AppBackground';
import { NexAvatar } from '../components/avatar/NexAvatar';
import { theme } from '../theme';
import { useApp } from '../context/AppContext';
import type { ScreenNavProp } from '../types/navigation';

interface SplashScreenProps {
  navigation: ScreenNavProp<'Splash'>;
}

export const SplashScreen: React.FC<SplashScreenProps> = ({ navigation }) => {
  const insets = useSafeAreaInsets();
  const progressAnim = useRef(new Animated.Value(0)).current;
  const { isAuthenticated, isAuthReady, hasCompletedIntro, hasSelectedLanguage, t } = useApp();
  const animationDoneRef = useRef(false);
  const hasNavigatedRef = useRef(false);
  const authStateRef = useRef({ isAuthenticated, isAuthReady });
  authStateRef.current = { isAuthenticated, isAuthReady };
  // Hard-deadline escape hatch: when true, navigation proceeds even if isAuthReady is false.
  const forceNavigateRef = useRef(false);

  // Determine and perform the destination route using literal screen names so
  // TypeScript can match them to the overloaded navigation.replace() signatures.
  const tryNavigate = useCallback((): void => {
    if (hasNavigatedRef.current) return;
    if (!animationDoneRef.current && !forceNavigateRef.current) return;
    // When not forced, require auth resolution before routing.
    if (!forceNavigateRef.current && !isAuthReady) return;

    hasNavigatedRef.current = true;

    if (!hasCompletedIntro) {
      // Intro video takes priority on first-ever launch.
      navigation.replace('IntroVideo');
    } else if (!hasSelectedLanguage) {
      // First launch after intro: show language selection.
      navigation.replace('Language');
    } else if (authStateRef.current.isAuthenticated) {
      navigation.replace('Home');
    } else {
      navigation.replace('Welcome');
    }
  }, [navigation, isAuthReady, hasCompletedIntro, hasSelectedLanguage, forceNavigateRef.current]);

  const tryNavigateRef = useRef(tryNavigate);
  tryNavigateRef.current = tryNavigate;

  // Animation: 2.4s progress bar with completion callback
  useEffect(() => {
    const animation = Animated.timing(progressAnim, {
      toValue: 1,
      duration: 2400,
      useNativeDriver: false,
    });

    animation.start(() => {
      animationDoneRef.current = true;
      tryNavigateRef.current();
    });

    // Safety timer: fires at 2.8s if the animation callback was skipped
    const safetyTimer = setTimeout(() => {
      animationDoneRef.current = true;
      tryNavigateRef.current();
    }, 2800);

    return () => {
      animation.stop();
      clearTimeout(safetyTimer);
    };
  }, [progressAnim]);

  // Re-evaluate navigation whenever auth/preference state resolves after animation
  useEffect(() => {
    if (animationDoneRef.current) {
      tryNavigateRef.current();
    }
  }, [isAuthReady, hasCompletedIntro, hasSelectedLanguage]);

  // Hard deadline: guarantee the splash screen never remains stuck indefinitely.
  // If auth restoration or preference loading is still pending after 8s, navigate
  // anyway using whatever state is available. Welcome is the safe default for
  // unauthenticated/unknown users. This does NOT mark the user as authenticated —
  // it only allows the UI to leave the splash screen.
  useEffect(() => {
    const hardTimer = setTimeout(() => {
      forceNavigateRef.current = true;
      tryNavigateRef.current();
    }, 8000);

    return () => clearTimeout(hardTimer);
  }, []);

  const progressBarWidth = progressAnim.interpolate({
    inputRange: [0, 1],
    outputRange: ['0%', '100%'],
  });

  return (
    <AppBackground style={styles.container}>
      <View
        style={[
          styles.content,
          {
            paddingTop: insets.top + theme.spacing.xl,
            paddingBottom: insets.bottom + theme.spacing.xl,
          },
        ]}
      >
        {/* Authoritative Hero Robot Avatar (No Orbit / No Ring / No Halo) */}
        <View style={styles.avatarContainer}>
          <NexAvatar variant="hero" size="hero" hideHalo />
        </View>

        {/* Identity & Subtitle from Reference Screen 01 */}
        <View style={styles.textContainer}>
          <Text style={styles.title}>{t('splash_title')}</Text>
          <Text style={styles.subtitle}>{t('splash_subtitle')}</Text>
          <Text style={styles.caption}>{t('splash_caption')}</Text>
        </View>

        {/* Glowing Cyan Loading Bar from Reference Screen 01 */}
        <View style={styles.progressWrapper}>
          <View style={styles.progressTrack}>
            <Animated.View
              style={[
                styles.progressBar,
                { width: progressBarWidth },
              ]}
            />
          </View>
        </View>
      </View>
    </AppBackground>
  );
};

const styles = StyleSheet.create({
  container: {
    flex: 1,
  },
  content: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: theme.spacing.lg,
  },
  avatarContainer: {
    flex: 1,
    justifyContent: 'center',
    alignItems: 'center',
    marginTop: theme.spacing.lg,
  },
  textContainer: {
    alignItems: 'center',
    marginBottom: theme.spacing.xl,
  },
  title: {
    fontSize: 48,
    fontWeight: theme.typography.fontWeight.bold,
    color: theme.colors.text.primary,
    letterSpacing: 4,
    shadowColor: theme.colors.accent.primary,
    shadowOffset: { width: 0, height: 0 },
    shadowOpacity: 0.8,
    shadowRadius: 16,
    elevation: 8,
  },
  subtitle: {
    fontSize: theme.typography.fontSize.md,
    fontWeight: theme.typography.fontWeight.semiBold,
    color: theme.colors.text.secondary,
    marginTop: theme.spacing.xs,
    letterSpacing: 0.5,
  },
  caption: {
    fontSize: theme.typography.fontSize.xs,
    color: theme.colors.text.muted,
    marginTop: theme.spacing.xxs,
    letterSpacing: 0.8,
  },
  progressWrapper: {
    width: '60%',
    alignItems: 'center',
    marginBottom: theme.spacing.md,
  },
  progressTrack: {
    width: '100%',
    height: 4,
    backgroundColor: 'rgba(255, 255, 255, 0.1)',
    borderRadius: 2,
    overflow: 'hidden',
  },
  progressBar: {
    height: '100%',
    backgroundColor: theme.colors.accent.primary,
    borderRadius: 2,
    shadowColor: theme.colors.accent.primary,
    shadowOffset: { width: 0, height: 0 },
    shadowOpacity: 1,
    shadowRadius: 8,
  },
});
