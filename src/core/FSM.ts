export type StateName = string;

export interface State<Context> {
  enter(ctx: Context): void | Promise<void>;
  update(ctx: Context, dt: number): void | Promise<void>;
  exit(ctx: Context): void | Promise<void>;
}

export class FSM<Context> {
  private currentState: State<Context> | null = null;
  private currentStateName: StateName = '';
  private readonly states: Map<StateName, State<Context>> = new Map();
  private readonly context: Context;
  private transitionPending: StateName | null = null;

  constructor(context: Context, initialState: StateName) {
    this.context = context;
    this.transitionPending = initialState;
  }

  register(name: StateName, state: State<Context>): this {
    this.states.set(name, state);
    return this;
  }

  async update(dt: number): Promise<void> {
    if (this.transitionPending) {
      await this.performTransition();
    }
    if (this.currentState) {
      await this.currentState.update(this.context, dt);
    }
  }

  transition(to: StateName): void {
    if (!this.states.has(to)) {
      console.warn(`FSM: State "${to}" not registered`);
      return;
    }
    this.transitionPending = to;
  }

  getCurrentState(): StateName { return this.currentStateName; }
  getContext(): Context { return this.context; }

  private async performTransition(): Promise<void> {
    const fromName = this.currentStateName;
    const toName = this.transitionPending!;
    this.transitionPending = null;

    if (fromName === toName) return;

    if (this.currentState) {
      await this.currentState.exit(this.context);
    }

    this.currentState = this.states.get(toName)!;
    this.currentStateName = toName;

    await this.currentState.enter(this.context);
  }
}

export function createState<Context>(
  enter: (ctx: Context) => void | Promise<void>,
  update: (ctx: Context, dt: number) => void | Promise<void>,
  exit: (ctx: Context) => void | Promise<void> = () => {}
): State<Context> {
  return { enter, update, exit };
}