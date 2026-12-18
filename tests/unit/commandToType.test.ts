import { describe, expect, it } from 'vitest';
import { canTypeInTerminal } from '../../src/core/permissions/shell';
import { commandToType } from '../../src/core/sessions/commandToType';
import type { Session } from '../../src/core/sessions/model';

const ran = (command: string, cwd = 'packages/api'): Pick<Session, 'messages'> => ({
  messages: [
    { role: 'user', id: 'u', content: 'test it', createdAt: 0 },
    {
      role: 'assistant',
      id: 'a',
      content: '',
      createdAt: 0,
      toolCalls: [{ id: 'c1', name: 'execute_terminal', arguments: JSON.stringify({ command }) }],
    },
    {
      role: 'tool',
      id: 't',
      toolCallId: 'c1',
      toolName: 'execute_terminal',
      content: 'ok',
      status: 'success',
      createdAt: 0,
      display: { kind: 'command', command, cwd, output: 'ok', exitCode: 0, timedOut: false },
    },
  ],
});

describe('typing a command of the chat into a terminal', () => {
  it('finds the command and the folder it ran in from the chat', () => {
    expect(commandToType(ran('npm test -- --run'), 'c1')).toEqual({ command: 'npm test -- --run', cwd: 'packages/api' });
  });

  it('refuses a call that is not a command that ran in this chat', () => {
    expect(commandToType(ran('npm test'), 'c2')).toEqual({ error: 'This command is no longer in the chat.' });
    const read: Pick<Session, 'messages'> = {
      messages: [{ role: 'tool', id: 't', toolCallId: 'c1', toolName: 'read_file', content: 'x', status: 'success', createdAt: 0 }],
    };
    expect(commandToType(read, 'c1')).toEqual({ error: 'This command is no longer in the chat.' });
  });

  it('never types a command a shell would act on, or one whose text hides characters', () => {
    for (const command of ['npm test\nrm -rf ~', 'npm test\r', 'git\tstatus', 'ls ‮gnp.exe', 'echo ​hi', 'a\u001Bb', '  ']) {
      expect(canTypeInTerminal(command)).toBe(false);
      expect(commandToType(ran(command), 'c1')).toHaveProperty('error');
    }
    expect(canTypeInTerminal('git log --oneline -5 | head -3')).toBe(true);
  });
});
