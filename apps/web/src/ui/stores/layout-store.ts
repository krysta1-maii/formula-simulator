import { createSignal } from 'solid-js';
import {
  EXCLUSIVE_PANEL_MAX_WIDTH,
  MOBILE_DRAWER_MAX_WIDTH,
  isExclusivePanelWidth,
  isMobileDrawerWidth,
} from '../hooks/breakpoints';

export type LeftPanelTab = 'setup' | 'condition' | 'view';

export { EXCLUSIVE_PANEL_MAX_WIDTH, MOBILE_DRAWER_MAX_WIDTH };

export function createLayoutStore(
  initialWidth = typeof window !== 'undefined' && window.innerWidth > 0 ? window.innerWidth : 1440,
) {
  // Responsive layout signals (<=1360px mutually exclusive panels & <=980px mobile drawer).
  const [viewportWidth, setViewportWidth] = createSignal(initialWidth);
  const [activeLeftTab, setActiveLeftTab] = createSignal<LeftPanelTab>('setup');
  const [leftPanelOpen, setLeftPanelOpenRaw] = createSignal(initialWidth > MOBILE_DRAWER_MAX_WIDTH);
  const [rightPanelOpen, setRightPanelOpenRaw] = createSignal(initialWidth > EXCLUSIVE_PANEL_MAX_WIDTH);
  const [mobileDrawerOpen, setMobileDrawerOpen] = createSignal(false);
  const [mobileDrawerSide, setMobileDrawerSide] = createSignal<'left' | 'right'>('left');

  const isMobileLayout = () => isMobileDrawerWidth(viewportWidth());
  const isExclusivePanelLayout = () => isExclusivePanelWidth(viewportWidth());

  function updateViewportWidth(width: number): void {
    setViewportWidth(width);
    if (width <= MOBILE_DRAWER_MAX_WIDTH) {
      setLeftPanelOpenRaw(false);
      setRightPanelOpenRaw(false);
    } else if (width <= EXCLUSIVE_PANEL_MAX_WIDTH) {
      setMobileDrawerOpen(false);
      if (leftPanelOpen() && rightPanelOpen()) {
        setRightPanelOpenRaw(false);
      }
    } else {
      setMobileDrawerOpen(false);
    }
  }

  // Responsive panel toggles obeying <=1360px mutual exclusion & <=980px mobile drawer.
  function setLeftPanelOpen(open: boolean): void {
    if (isMobileLayout()) {
      setMobileDrawerSide('left');
      setMobileDrawerOpen(open);
      return;
    }
    if (open && isExclusivePanelLayout()) {
      setRightPanelOpenRaw(false);
    }
    setLeftPanelOpenRaw(open);
  }

  function setRightPanelOpen(open: boolean): void {
    if (isMobileLayout()) {
      setMobileDrawerSide('right');
      setMobileDrawerOpen(open);
      return;
    }
    if (open && isExclusivePanelLayout()) {
      setLeftPanelOpenRaw(false);
    }
    setRightPanelOpenRaw(open);
  }

  function toggleLeftPanel(): void {
    if (isMobileLayout()) {
      if (mobileDrawerOpen() && mobileDrawerSide() === 'left') {
        setMobileDrawerOpen(false);
      } else {
        setMobileDrawerSide('left');
        setMobileDrawerOpen(true);
      }
      return;
    }
    setLeftPanelOpen(!leftPanelOpen());
  }

  function toggleRightPanel(): void {
    if (isMobileLayout()) {
      if (mobileDrawerOpen() && mobileDrawerSide() === 'right') {
        setMobileDrawerOpen(false);
      } else {
        setMobileDrawerSide('right');
        setMobileDrawerOpen(true);
      }
      return;
    }
    setRightPanelOpen(!rightPanelOpen());
  }

  return {
    viewportWidth,
    activeLeftTab,
    setActiveLeftTab,
    leftPanelOpen,
    setLeftPanelOpen,
    toggleLeftPanel,
    rightPanelOpen,
    setRightPanelOpen,
    toggleRightPanel,
    mobileDrawerOpen,
    setMobileDrawerOpen,
    mobileDrawerSide,
    setMobileDrawerSide,
    isMobileLayout,
    isExclusivePanelLayout,
    updateViewportWidth,
  };
}

export type LayoutStore = ReturnType<typeof createLayoutStore>;
