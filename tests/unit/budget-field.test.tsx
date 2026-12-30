import React from 'react';
import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import PlanningForm, { BUDGET_PRESETS, budgetPresetOf } from '../../src/components/PlanningForm';
import { emptyMemory } from '../../src/lib/memory';

const setup = () => {
  const onSubmit = vi.fn();
  render(<PlanningForm loading={false} onSubmit={onSubmit} memory={emptyMemory()} />);
  fireEvent.change(screen.getByTestId('field-destination'), { target: { value: 'Tokyo' } });
  return onSubmit;
};
const min = () => screen.getByTestId('field-budget-min') as HTMLInputElement;
const max = () => screen.getByTestId('field-budget-max') as HTMLInputElement;

describe('budget: presets plus typed amounts, no sliders', () => {
  it('starts on "Comfort" with its amounts filled in; a preset tap fills both fields', () => {
    setup();
    expect(min().type).toBe('number');
    expect([min().value, max().value]).toEqual(['400', '900']);
    expect(screen.getByTestId('budget-preset-comfort').getAttribute('aria-pressed') ?? screen.getByTestId('budget-preset-comfort').className).toMatch(/true|accent/);
    fireEvent.click(screen.getByTestId('budget-preset-luxury'));
    expect([min().value, max().value]).toEqual(['2000', '5000']);
  });

  it('typed amounts become a custom budget and are what gets submitted', () => {
    const onSubmit = setup();
    fireEvent.change(min(), { target: { value: '250' } });
    fireEvent.change(max(), { target: { value: '700' } });
    expect(budgetPresetOf({ min: 250, max: 700 })).toBe('custom');
    fireEvent.click(screen.getByTestId('submit-plan'));
    expect(onSubmit.mock.calls[0][0].budget).toEqual({ min: 250, max: 700 });
  });

  it('an empty field or a maximum below the minimum shows a message and blocks submitting', () => {
    const onSubmit = setup();
    fireEvent.change(max(), { target: { value: '100' } });
    expect(screen.getByTestId('budget-error')).toBeTruthy();
    expect((screen.getByTestId('submit-plan') as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(max(), { target: { value: '' } });
    expect(screen.getByTestId('budget-error')).toBeTruthy();
    fireEvent.click(screen.getByTestId('budget-preset-economy'));
    expect(screen.queryByTestId('budget-error')).toBeNull();
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it('presets do not overlap and grow', () => {
    for (let i = 1; i < BUDGET_PRESETS.length; i++) expect(BUDGET_PRESETS[i].min).toBe(BUDGET_PRESETS[i - 1].max);
  });
});
