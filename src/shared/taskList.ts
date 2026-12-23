/** The list of steps the model keeps for a longer request (`update_tasks`). */
export interface TaskItem {
  text: string;
  state: 'todo' | 'doing' | 'done';
}

export const taskProgress = (tasks: readonly TaskItem[]) =>
  `${tasks.filter((t) => t.state === 'done').length} of ${tasks.length}`;
