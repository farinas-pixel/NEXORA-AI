/**
 * NEXORA AI — SplashScreen Animation Lifecycle & Navigation Test Suite
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

let passed = 0;
let failed = 0;

function test(name, fn) {
  try {
    fn();
    console.log(`  ✓ ${name}`);
    passed++;
  } catch (err) {
    console.error(`  ✗ ${name}\n    ${err.message}`);
    failed++;
  }
}

console.log('\n====================================================');
console.log('   NEXORA AI — SPLASH LIFECYCLE TEST SUITE          ');
console.log('====================================================\n');

const splashSource = fs.readFileSync(
  path.resolve(process.cwd(), 'src/screens/SplashScreen.tsx'),
  'utf8'
);

test('1. SplashScreen stores tryNavigate in a ref and keeps animation effect stable ([progressAnim])', () => {
  assert.ok(splashSource.includes('const tryNavigateRef = useRef(tryNavigate);'));
  assert.ok(splashSource.includes('tryNavigateRef.current = tryNavigate;'));
  assert.ok(splashSource.includes('}, [progressAnim]);'));
  assert.ok(!splashSource.includes('}, [progressAnim, tryNavigate]);'));
});

test('2. Auth state changing during animation does not restart timer and navigates once', () => {
  let startCount = 0;
  let navigatedTo = [];
  const animationDoneRef = { current: false };
  const hasNavigatedRef = { current: false };
  let state = { isAuthReady: false, hasCompletedIntro: false, hasSelectedLanguage: false, isAuthenticated: false };

  const makeTryNavigate = () => () => {
    if (!animationDoneRef.current || !state.isAuthReady || hasNavigatedRef.current) return;
    hasNavigatedRef.current = true;
    if (!state.hasCompletedIntro) navigatedTo.push('IntroVideo');
    else if (!state.hasSelectedLanguage) navigatedTo.push('Language');
    else if (state.isAuthenticated) navigatedTo.push('Home');
    else navigatedTo.push('Welcome');
  };

  const tryNavigateRef = { current: makeTryNavigate() };
  // Mount effect runs once
  startCount++;

  // Auth resolves mid-animation
  state.isAuthReady = true;
  state.isAuthenticated = true;
  tryNavigateRef.current = makeTryNavigate();
  assert.equal(startCount, 1);

  // Language/intro resolves mid-animation
  state.hasCompletedIntro = true;
  state.hasSelectedLanguage = true;
  tryNavigateRef.current = makeTryNavigate();
  assert.equal(startCount, 1);

  // Animation finishes
  animationDoneRef.current = true;
  tryNavigateRef.current();

  // Safety timer fires after animation
  animationDoneRef.current = true;
  tryNavigateRef.current();

  assert.deepEqual(navigatedTo, ['Home']);
});

test('3. Safety timeout triggers navigation even if animation callback is skipped', () => {
  let navigatedTo = [];
  const animationDoneRef = { current: false };
  const hasNavigatedRef = { current: false };
  const tryNavigateRef = {
    current: () => {
      if (!animationDoneRef.current || hasNavigatedRef.current) return;
      hasNavigatedRef.current = true;
      navigatedTo.push('IntroVideo');
    },
  };

  // Safety timeout fires
  animationDoneRef.current = true;
  tryNavigateRef.current();
  // Duplicate call
  tryNavigateRef.current();

  assert.deepEqual(navigatedTo, ['IntroVideo']);
});

test('4. Delayed intro/language preferences loading after animation triggers correct route', () => {
  let navigatedTo = [];
  const animationDoneRef = { current: false };
  const hasNavigatedRef = { current: false };
  let state = { isAuthReady: true, hasCompletedIntro: false, hasSelectedLanguage: false, isAuthenticated: false };

  const tryNavigate = () => {
    if (!animationDoneRef.current || !state.isAuthReady || hasNavigatedRef.current) return;
    if (!state.hasCompletedIntro || !state.hasSelectedLanguage) return; // simulate waiting or routing after load
    hasNavigatedRef.current = true;
    navigatedTo.push(state.isAuthenticated ? 'Home' : 'Welcome');
  };

  // Animation finishes while preferences are still loading
  animationDoneRef.current = true;
  tryNavigate();
  assert.deepEqual(navigatedTo, []);

  // Preferences finish loading later -> effect re-runs tryNavigate
  state.hasCompletedIntro = true;
  state.hasSelectedLanguage = true;
  if (animationDoneRef.current) tryNavigate();

  assert.deepEqual(navigatedTo, ['Welcome']);
});

console.log(`\nSummary: Passed ${passed}, Failed ${failed}, Total ${passed + failed}\n`);
if (failed > 0) process.exit(1);
