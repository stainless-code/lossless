/** Moves a number to its goal like something heavy: fast at first, and it doesn't swing. */
export interface Spring {
  value: number;
  goal: number;
  /** Goes there, after so many seconds. */
  aim(goal: number, wait?: number): void;
  /** Is there at once. */
  put(value: number): void;
  /** Whether it still moves. */
  step(seconds: number): boolean;
}

const PARTS = 4;

export function createSpring(
  value: number,
  stiffness = 60,
  damping = 2 * Math.sqrt(stiffness),
): Spring {
  let speed = 0;
  let wait = 0;
  let next = value;
  return {
    value,
    goal: value,
    aim(goal, after = 0) {
      next = goal;
      wait = after;
      if (after <= 0) this.goal = goal;
    },
    put(to) {
      this.value = this.goal = next = to;
      speed = wait = 0;
    },
    step(seconds) {
      if (wait > 0) {
        wait -= seconds;
        if (wait <= 0) this.goal = next;
      }
      const part = seconds / PARTS;
      for (let index = 0; index < PARTS; index++) {
        speed +=
          ((this.goal - this.value) * stiffness - speed * damping) * part;
        this.value += speed * part;
      }
      if (Math.abs(this.goal - this.value) < 0.001 && Math.abs(speed) < 0.005) {
        this.value = this.goal;
        speed = 0;
        return wait > 0;
      }
      return true;
    },
  };
}
