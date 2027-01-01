import React from 'react';
import { describe, expect, it } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import ConversationPane from '../../src/components/ConversationPane';
import { emptyMemory } from '../../src/lib/memory';
import { newTurn } from '../../src/lib/editFlow';
import type { Itinerary, PlanningInput } from '../../src/types';

const input: PlanningInput = {
  destination: 'Kyoto',
  startDate: '2026-05-20',
  endDate: '2026-05-22',
  people: 2,
  groupType: 'couple',
  vibes: ['food'],
  budget: { min: 300, max: 1500 },
  specialNeeds: [],
};
const itinerary: Itinerary = { title: 'Kyoto trip', destination: 'Kyoto', startDate: '2026-05-20', endDate: '2026-05-22', days: [] };

function renderPane(over: Partial<React.ComponentProps<typeof ConversationPane>> = {}) {
  return render(
    <ConversationPane
      stage="ready"
      input={input}
      itinerary={itinerary}
      error=""
      clarifyQuestions={[]}
      onClarifyResolve={() => {}}
      onSubmit={() => {}}
      memory={emptyMemory()}
      formOpen={false}
      onToggleForm={() => {}}
      {...over}
    />,
  );
}

describe('ConversationPane edits', () => {
  it('keeps the message box disabled before a plan exists', () => {
    renderPane({ stage: 'idle', input: null, itinerary: null, onSendMessage: () => {} });
    expect(screen.getByTestId('message-input')).toBeDisabled();
    expect(screen.getByTestId('send-button')).toBeDisabled();
    expect(screen.getByTestId('photo-button')).toBeDisabled();
  });

  it('sends a trimmed message and clears the box once a plan is ready', () => {
    const sent: string[] = [];
    renderPane({ onSendMessage: text => sent.push(text) });
    const box = screen.getByTestId('message-input') as HTMLInputElement;
    expect(box).not.toBeDisabled();
    expect(screen.getByTestId('send-button')).toBeDisabled();
    fireEvent.change(box, { target: { value: '  swap the museum for ramen  ' } });
    expect(screen.getByTestId('send-button')).not.toBeDisabled();
    fireEvent.submit(box.closest('form')!);
    expect(sent).toEqual(['swap the museum for ramen']);
    expect(box.value).toBe('');
    // The photo button is still feature D's job.
    expect(screen.getByTestId('photo-button')).toBeDisabled();
  });

  it('renders the edit turns with their kind and a busy bubble', () => {
    renderPane({
      onSendMessage: () => {},
      editBusy: true,
      messages: [newTurn('user', 'make day 2 easier'), newTurn('assistant', 'Which period?', 'question'), newTurn('assistant', 'Done: 1 stop changed', 'done')],
    });
    const turns = screen.getAllByTestId(/^turn-/);
    expect(turns.map(el => el.getAttribute('data-kind'))).toEqual([null, 'question', 'done']);
    expect(screen.getByTestId('edit-busy')).toBeInTheDocument();
    expect(screen.getByTestId('message-input')).toBeDisabled();
  });

  it('the camera takes up to 9 Xiaohongshu screenshots once a plan exists (plan Sprint 5)', () => {
    const batches: string[][] = [];
    renderPane({ onSendMessage: () => {}, onXhsFiles: fs => batches.push(fs.map(f => f.name)) });
    expect(screen.getByTestId('photo-button')).not.toBeDisabled();
    const input = screen.getByTestId('photo-input') as HTMLInputElement;
    expect(input.multiple).toBe(true);
    expect(input.accept).toContain('image/jpeg');
    const files = Array.from({ length: 11 }, (_, i) => new File(['x'], `s${i}.jpg`, { type: 'image/jpeg' }));
    fireEvent.change(input, { target: { files } });
    expect(batches[0]).toHaveLength(9);
  });

  it('a pasted Xiaohongshu link is read for places instead of being sent as an edit', () => {
    const links: string[] = [];
    const edits: string[] = [];
    renderPane({ onSendMessage: t => edits.push(t), onXhsLink: u => links.push(u) });
    const box = screen.getByTestId('message-input');
    fireEvent.change(box, { target: { value: '看看这篇 http://xhslink.com/a/AbC123 好不好' } });
    fireEvent.submit(box.closest('form')!);
    expect(links).toEqual(['看看这篇 http://xhslink.com/a/AbC123 好不好']);
    expect(edits).toEqual([]);
  });

  it('renders the Xiaohongshu card while reading', () => {
    renderPane({ onSendMessage: () => {}, onXhsFiles: () => {}, xhs: { status: 'reading', source: 'screenshot', count: 3 } });
    expect(screen.getByTestId('xhs-reading')).toBeInTheDocument();
  });

  it('keeps the card where it was opened; later turns come below it', () => {
    const messages = [newTurn('user', 'Sent 1 screenshot'), newTurn('assistant', 'Added it', 'done'), newTurn('user', '我想去图书馆')];
    const empty = { verified: [], unverified: [], injectionRemoved: 0 };
    renderPane({ onSendMessage: () => {}, onXhsFiles: () => {}, messages, xhsAfter: 1, xhs: { status: 'ready', source: 'screenshot', result: empty, added: 1 } });
    const items = [...screen.getByTestId('edit-messages').children].map(li => li.textContent ?? '');
    expect(items[0]).toBe('Sent 1 screenshot');
    expect(items[1]).toContain('All added to the trip.');
    expect(items[3]).toBe('我想去图书馆');
  });
});
