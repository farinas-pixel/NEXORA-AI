import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  View,
  StyleSheet,
  TouchableOpacity,
  Platform,
  StatusBar,
  ActivityIndicator,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useFocusEffect } from '@react-navigation/native';
import { useVideoPlayer, VideoView } from 'expo-video';
import { Ionicons } from '@expo/vector-icons';
import { theme } from '../theme';
import { useApp } from '../context/AppContext';
import type { ScreenNavProp } from '../types/navigation';

interface IntroVideoScreenProps {
  navigation: ScreenNavProp<'IntroVideo'>;
}

const introVideoAsset = require('../../assets/robot/Nexora_intro_video.mp4');

export const IntroVideoScreen: React.FC<IntroVideoScreenProps> = ({ navigation }) => {
  const insets = useSafeAreaInsets();
  const hasNavigatedRef = useRef(false);
  const [isMuted, setIsMuted] = useState(false);
  const [isLoading, setIsLoading] = useState(true);
  const { completeIntro, hasCompletedIntro } = useApp();

  const handleVideoComplete = useCallback(async () => {
    if (hasNavigatedRef.current) return;
    hasNavigatedRef.current = true;
    await completeIntro();
    navigation.replace('Splash');
  }, [navigation, completeIntro]);

  const handleFinish = useCallback(() => {
    if (hasNavigatedRef.current) return;
    hasNavigatedRef.current = true;
    navigation.replace('Splash');
  }, [navigation]);

  const player = useVideoPlayer(introVideoAsset, (p) => {
    p.loop = false;
    p.muted = false;
  });

  const safePlay = useCallback(() => {
    if (hasNavigatedRef.current) return;

    if (Platform.OS === 'web') {
      const mountedVideos = (player as any)._mountedVideos as Set<HTMLVideoElement> | undefined;
      if (mountedVideos && mountedVideos.size > 0) {
        mountedVideos.forEach((video) => {
          const promise = video.play();
          if (promise && typeof promise.catch === 'function') {
            promise.catch((err) => {
              // If unmuted autoplay is blocked by browser policy, fallback immediately to muted autoplay
              if (err && err.name === 'NotAllowedError') {
                player.muted = true;
                setIsMuted(true);
                video.muted = true;
                video.play().catch(() => {});
              }
            });
          }
        });
        return;
      }
    }

    try {
      player.play();
    } catch {
      try {
        player.muted = true;
        setIsMuted(true);
        player.play();
      } catch {
        // If playback cannot start, safety timer will transition
      }
    }
  }, [player]);

  // Screen focus handling
  useFocusEffect(
    useCallback(() => {
      if (player.status === 'readyToPlay' && !player.playing) {
        safePlay();
      }
      return () => {
        try {
          player.pause();
        } catch {
          // ignore
        }
      };
    }, [player, safePlay])
  );

  // Video player event listeners and lifecycle
  useEffect(() => {
    // If player is already ready on mount, trigger playback immediately
    if (player.status === 'readyToPlay') {
      setIsLoading(false);
      safePlay();
    }

    const endSub = player.addListener('playToEnd', () => {
      handleVideoComplete();
    });

    const statusSub = player.addListener('statusChange', ({ status }) => {
      if (status === 'readyToPlay') {
        setIsLoading(false);
        safePlay();
      } else if (status === 'error') {
        setIsLoading(false);
        handleFinish();
      }
    });

    const playingSub = player.addListener('playingChange', ({ isPlaying }) => {
      if (isPlaying) {
        setIsLoading(false);
      }
    });

    // Safety guard: if intro was already completed (e.g., async storage loaded
    // after initial render), do not replay the video. Navigate away immediately.
    useEffect(() => {
      if (hasCompletedIntro && !hasNavigatedRef.current) {
        hasNavigatedRef.current = true;
        navigation.replace('Splash');
      }
    }, [hasCompletedIntro, navigation]);

    // Short check to guarantee playback starts once view mounts
    const mountCheckTimer = setTimeout(() => {
      if (!player.playing) {
        safePlay();
      }
    }, 200);

    // Fallback safety timeout in case video fails or hangs
    const safetyTimer = setTimeout(() => {
      handleFinish();
    }, 12000);

    return () => {
      endSub.remove();
      statusSub.remove();
      playingSub.remove();
      clearTimeout(mountCheckTimer);
      clearTimeout(safetyTimer);
    };
  }, [player, safePlay, handleFinish]);

  const toggleSound = () => {
    const nextMuted = !isMuted;
    setIsMuted(nextMuted);
    player.muted = nextMuted;
  };

  return (
    <View style={styles.container}>
      <StatusBar barStyle="light-content" backgroundColor="#05020B" translucent />

      {/* Video View */}
      <VideoView
        style={styles.video}
        player={player}
        nativeControls={false}
        contentFit="contain"
      />

      {/* Loading Indicator */}
      {isLoading && (
        <View style={styles.loadingContainer} pointerEvents="none">
          <ActivityIndicator size="large" color="#00E5FF" />
        </View>
      )}

      {/* Top Floating Audio Control */}
      <View style={[styles.controlsOverlay, { top: Math.max(insets.top + 12, 20) }]}>
        <TouchableOpacity
          style={styles.controlPill}
          onPress={toggleSound}
          activeOpacity={0.7}
          accessibilityRole="button"
          accessibilityLabel={isMuted ? 'Unmute video' : 'Mute video'}
        >
          <Ionicons
            name={isMuted ? 'volume-mute' : 'volume-high'}
            size={18}
            color={theme.colors.text.primary}
          />
        </TouchableOpacity>
      </View>
    </View>
  );
};

const styles = StyleSheet.create({
  container: {
    flex: 1,
    width: '100%',
    height: '100%',
    backgroundColor: '#05020B',
    justifyContent: 'center',
    alignItems: 'center',
    overflow: 'hidden',
    position: 'relative',
  },
  video: {
    width: '100%',
    height: '100%',
    position: 'absolute',
    left: 0,
    top: 0,
    right: 0,
    bottom: 0,
    backgroundColor: '#05020B',
  },
  loadingContainer: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
    justifyContent: 'center',
    alignItems: 'center',
    zIndex: 5,
  },
  controlsOverlay: {
    position: 'absolute',
    right: 20,
    zIndex: 10,
  },
  controlPill: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: 'rgba(255, 255, 255, 0.15)',
    width: 40,
    height: 40,
    borderRadius: 20,
    borderWidth: 1,
    borderColor: 'rgba(255, 255, 255, 0.22)',
  },
});
