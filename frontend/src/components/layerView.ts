export interface LayerViewState {
  visible: boolean;
  opacity: number;
}

export type MoveDirection = "up" | "down";

export const DEFAULT_VIEW_STATE: LayerViewState = { visible: false, opacity: 1 };
