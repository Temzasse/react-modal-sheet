import {
  animate,
  type DragHandler,
  mix,
  motion,
  type Transition,
  useMotionValue,
  useReducedMotion,
  useTransform,
} from 'motion/react';
import React, {
  forwardRef,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
} from 'react';
import { createPortal } from 'react-dom';
import useMeasure from 'react-use-measure';

import {
  DEFAULT_DRAG_CLOSE_THRESHOLD,
  DEFAULT_DRAG_VELOCITY_THRESHOLD,
  DEFAULT_TWEEN_CONFIG,
  IS_SSR,
  REDUCED_MOTION_TWEEN_CONFIG,
} from './constants';
import { ExposedSheetContext, InternalSheetContext } from './context';
import { useDimensions } from './hooks/use-dimensions';
import { useIsomorphicLayoutEffect } from './hooks/use-isomorphic-layout-effect';
import { useKeyboardAvoidance } from './hooks/use-keyboard-avoidance';
import { useModalEffect } from './hooks/use-modal-effect';
import { usePreventScroll } from './hooks/use-prevent-scroll';
import { useSheetState } from './hooks/use-sheet-state';
import { useStableCallback } from './hooks/use-stable-callback';
import { classifyDragEnd, computeSnapPoints } from './snap';
import { styles } from './styles';
import type {
  ExposedContextType,
  InternalContextType,
  SheetProps,
  SheetSnapPoint,
} from './types';
import { applyStyles, clamp, waitForElement, willOpenKeyboard } from './utils';

export const Sheet = forwardRef<any, SheetProps>(
  (
    {
      avoidKeyboard = true,
      children,
      className = '',
      detent = 'default',
      disableDismiss = false,
      disableDrag: disableDragProp = false,
      disableScrollLocking = false,
      dragCloseThreshold = DEFAULT_DRAG_CLOSE_THRESHOLD,
      dragVelocityThreshold = DEFAULT_DRAG_VELOCITY_THRESHOLD,
      initialSnap,
      isOpen,
      modalEffectRootId,
      modalEffectThreshold,
      mountPoint,
      prefersReducedMotion = false,
      snapPoints: snapPointsProp,
      style,
      tweenConfig = DEFAULT_TWEEN_CONFIG,
      unstyled = false,
      onOpenStart,
      onOpenEnd,
      onClose,
      onCloseStart,
      onCloseEnd,
      onSnap,
      onDrag: onDragProp,
      onDragStart: onDragStartProp,
      onDragEnd: onDragEndProp,
      ...rest
    },
    ref
  ) => {
    const [sheetBoundsRef, sheetBounds] = useMeasure({ offsetSize: true });
    const sheetRef = useRef<HTMLDivElement>(null);
    const sheetHeight = Math.round(sheetBounds.height);
    const [currentSnap, setCurrentSnap] = useState(initialSnap);
    const { windowHeight } = useDimensions();
    const closedY = sheetHeight > 0 ? sheetHeight : windowHeight;
    const y = useMotionValue(closedY);
    const yInverted = useTransform(y, (val) => Math.max(sheetHeight - val, 0));
    const yProgress = useTransform(y, (val) => clamp(1 - val / closedY, 0, 1));
    const indicatorRotation = useMotionValue(0);
    const shouldReduceMotion = useReducedMotion();
    const reduceMotion = Boolean(prefersReducedMotion || shouldReduceMotion);
    const animationOptions: Transition = {
      type: 'tween',
      ...(reduceMotion ? REDUCED_MOTION_TWEEN_CONFIG : tweenConfig),
    };

    // +2 for tolerance in case the animated value is slightly off
    const zIndex = useTransform(y, (val) =>
      val + 2 >= closedY ? -1 : (style?.zIndex ?? 9999)
    );
    const visibility = useTransform(y, (val) =>
      val + 2 >= closedY ? 'hidden' : 'visible'
    );

    // Memo snap points as we expose them in context so we want them to be stable
    const snapPoints = useMemo(() => {
      return snapPointsProp && sheetHeight > 0
        ? computeSnapPoints({ sheetHeight, snapPointsProp })
        : [];
    }, [sheetHeight, snapPointsProp?.join('')]);

    // currentSnap can lag behind the target until the animation completes.
    const activeSnap = useRef<{
      snapIndex: number;
      startRatio: number;
      progress: number;
    } | null>(null);

    const syncSnapPosition = useStableCallback(() => {
      const snap = activeSnap.current;
      if (!snap || !isOpen) return;

      const target = snapPoints[snap.snapIndex];
      if (!target) return;

      const startY = snap.startRatio * sheetHeight;
      y.set(mix(startY, target.snapValueY, snap.progress));
    });

    const animateTo = useStableCallback((target: number | SheetSnapPoint) => {
      if (typeof target === 'number') {
        activeSnap.current = null;
        return animate(y, target, animationOptions);
      }

      // Animate progress so both endpoints can follow changes in sheet height.
      const startY = y.get();
      const snap = {
        snapIndex: target.snapIndex,
        startRatio: startY / closedY,
        // Let Motion skip the tween if we're already at the target.
        progress: startY === target.snapValueY ? 1 : 0,
      };
      activeSnap.current = snap;

      return y.start((onComplete) =>
        animate(snap.progress, 1, {
          ...animationOptions,
          onUpdate: (progress) => {
            snap.progress = progress;
            syncSnapPosition();
          },
          onComplete,
        })
      );
    });

    const updateSnap = useStableCallback((snapIndex: number) => {
      setCurrentSnap(snapIndex);
      onSnap?.(snapIndex);
    });

    const getSnapPoint = useStableCallback((snapIndex: number) => {
      if (snapPointsProp && snapPoints) {
        if (snapIndex < 0 || snapIndex >= snapPoints.length) {
          console.warn(
            `Invalid snap index ${snapIndex}. Snap points are: [${snapPointsProp.join(', ')}] and their computed values are: [${snapPoints
              .map((point) => point.snapValue)
              .join(', ')}]`
          );
          return null;
        }
        return snapPoints[snapIndex];
      }
      return null;
    });

    const snapTo = useStableCallback(async (snapIndex: number) => {
      if (!snapPointsProp) {
        console.warn('Snapping is not possible without `snapPoints` prop.');
        return;
      }

      const snapPoint = getSnapPoint(snapIndex);

      if (snapPoint === null) {
        console.warn(`Invalid snap index ${snapIndex}.`);
        return;
      }

      if (snapIndex === 0) {
        onClose();
        return;
      }

      await animateTo(snapPoint);
      updateSnap(snapIndex);
    });

    const keyboard = useKeyboardAvoidance({
      isEnabled: isOpen && avoidKeyboard,
      containerRef: sheetRef,
      onWillOpenKeyboard: async () => {
        const lastSnapPoint = snapPoints[snapPoints.length - 1];

        /**
         * If there are snap points and the sheet is not already at the last snap point,
         * move it there to make sure the focused input is not covered by the keyboard
         */
        if (lastSnapPoint && lastSnapPoint.snapIndex !== currentSnap) {
          await animateTo(lastSnapPoint);
          updateSnap(lastSnapPoint.snapIndex);
        }
      },
      onDidOpenKeyboard: (focusedElement) => {
        const sheetElement = sheetRef.current;
        if (!sheetElement) return;

        const inputRect = focusedElement.getBoundingClientRect();
        const containerRect = sheetElement.getBoundingClientRect();
        const scroller = sheetElement.querySelector(
          '.react-modal-sheet-content-scroller'
        ) as HTMLElement;

        const scrollTarget = Math.max(
          inputRect.top -
            containerRect.top +
            scroller.scrollTop -
            inputRect.height,
          0
        );

        requestAnimationFrame(() => {
          scroller.scrollTo({ top: scrollTarget, behavior: 'smooth' });
        });
      },
    });

    // Disable drag if the keyboard is open to avoid weird behavior
    const disableDrag = keyboard.isKeyboardOpen || disableDragProp;

    const blurActiveInput = useStableCallback(() => {
      /**
       * Find focused input inside the sheet and blur it when dragging starts
       * to prevent a weird ghost caret "bug" on mobile
       */
      const focusedElement = document.activeElement as HTMLElement | null;

      // Only blur the focused element if it's inside the sheet
      if (
        focusedElement &&
        willOpenKeyboard(focusedElement) &&
        sheetRef.current?.contains(focusedElement)
      ) {
        focusedElement.blur();
      }
    });

    const onDragStart = useStableCallback<DragHandler>((event, info) => {
      if (activeSnap.current) y.stop();
      activeSnap.current = null;
      blurActiveInput();
      onDragStartProp?.(event, info);
    });

    const onDrag = useStableCallback<DragHandler>((event, info) => {
      onDragProp?.(event, info);

      const currentY = y.get();

      // Update drag indicator rotation based on drag velocity
      const velocity = y.getVelocity();
      if (velocity > 0) indicatorRotation.set(10);
      if (velocity < 0) indicatorRotation.set(-10);

      // Make sure user cannot drag beyond the top of the sheet
      y.set(Math.max(currentY + info.delta.y, 0));
    });

    const onDragEnd = useStableCallback<DragHandler>((event, info) => {
      blurActiveInput();
      onDragEndProp?.(event, info);

      const currentY = y.get();

      const result = classifyDragEnd({
        y: currentY,
        info,
        sheetHeight,
        dragCloseThreshold,
        snapPoints,
        dragVelocityThreshold,
      });

      const wouldClose = result.yTo + 1 >= sheetHeight; // Allow 1px for rounding.
      let target: number | SheetSnapPoint = result.yTo;

      if (disableDismiss && wouldClose) {
        // Use the lowest open snap point or stay at the current position.
        target = snapPoints.find((point) => point.snapValue > 0) ?? currentY;
      } else if (result.snapIndex !== undefined) {
        target = snapPoints[result.snapIndex];
      }

      if (typeof target !== 'number') updateSnap(target.snapIndex);
      animateTo(target);

      if (wouldClose && !disableDismiss) onClose();

      // Reset indicator rotation after dragging
      indicatorRotation.set(0);
    });

    useModalEffect({
      y,
      detent,
      sheetHeight,
      snapPoints,
      rootId: modalEffectRootId,
      startThreshold: modalEffectThreshold,
    });

    // Run after useModalEffect so its y listener sees the new sheet height.
    useIsomorphicLayoutEffect(syncSnapPosition, [
      sheetHeight,
      syncSnapPosition,
    ]);

    /**
     * Motion should handle body scroll locking but it's not working properly on iOS.
     * Scroll locking from React Aria seems to work much better 🤷‍♂️
     */
    usePreventScroll({
      isDisabled: disableScrollLocking || !isOpen,
    });

    const state = useSheetState({
      isOpen,
      onOpen: async () => {
        onOpenStart?.();

        /**
         * This is not very React-y but we need to wait for the sheet
         * but we need to wait for the sheet to be rendered and visible
         * before we can measure it and animate it to the initial snap point.
         */
        await waitForElement('react-modal-sheet-container');

        const initialSnapPoint =
          initialSnap !== undefined ? getSnapPoint(initialSnap) : null;

        await animateTo(initialSnapPoint ?? 0);
        if (initialSnap !== undefined) updateSnap(initialSnap);
        onOpenEnd?.();
      },
      onClosing: async () => {
        onCloseStart?.();
        await animateTo(closedY);
        onCloseEnd?.();
      },
    });

    const dragProps: InternalContextType['dragProps'] = {
      drag: 'y',
      dragElastic: 0,
      dragMomentum: false,
      dragPropagation: false,
      onDrag,
      onDragStart,
      onDragEnd,
    };

    const internalContext: InternalContextType = {
      currentSnap,
      detent,
      disableDrag,
      dragProps,
      indicatorRotation,
      avoidKeyboard,
      prefersReducedMotion,
      sheetBoundsRef,
      sheetRef,
      unstyled,
      yProgress,
      y,
    };

    const exposedContext: ExposedContextType = {
      height: sheetHeight,
      currentSnap,
      snapPoints,
      snapTo,
      y,
      yInverted,
      yProgress,
    };

    useImperativeHandle(ref, () => exposedContext);

    const sheet = (
      <InternalSheetContext.Provider value={internalContext}>
        <motion.div
          {...rest}
          ref={ref}
          data-sheet-state={state}
          className={`react-modal-sheet-root ${className}`}
          style={{
            ...applyStyles(styles.root, unstyled),
            zIndex: state === 'closed' ? -1 : zIndex,
            visibility: state === 'closed' ? 'hidden' : visibility,
            ...style,
          }}
        >
          <ExposedSheetContext.Provider value={exposedContext}>
            {state !== 'closed' ? children : null}
          </ExposedSheetContext.Provider>
        </motion.div>
      </InternalSheetContext.Provider>
    );

    if (IS_SSR) return sheet;

    return createPortal(sheet, mountPoint ?? document.body);
  }
);

Sheet.displayName = 'Sheet';
