export interface PickItem {
  value: string;
  label: string;
  description?: string;
}

export type PickSource =
  | PickItem[]
  | Promise<PickItem[]>
  | (() => PickItem[] | Promise<PickItem[]>);

export interface PickOptions {
  title: string;
  options: PickSource;
  multi?: boolean;
}
