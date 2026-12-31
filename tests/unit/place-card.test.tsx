import React from 'react';
import { describe, it, expect } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { DndContext } from '@dnd-kit/core';
import { SortableContext } from '@dnd-kit/sortable';
import PlaceCard from '../../src/components/PlaceCard';
import type { Place } from '../../src/types';

const samplePlace: Place = {
  id: 'p1',
  name: 'Fushimi Inari',
  type: 'attraction',
  coordinates: { lat: 34.967, lng: 135.772 },
  rating: 4.8,
  ratingSource: 'amap',
  estimatedCost: 0,
  duration: 120,
  imageUrl: 'https://example.com/img.jpg',
  aiNote: '千本鸟居超出片',
};

function Wrap({ children }: { children: React.ReactNode }) {
  return (
    <DndContext>
      <SortableContext items={[samplePlace.id]}>{children}</SortableContext>
    </DndContext>
  );
}

const baseProps = {
  place: samplePlace,
  index: 0,
  period: 'morning' as const,
  isSelected: false,
  onSelect: () => {},
};

describe('PlaceCard', () => {
  it('renders the place name and meta', () => {
    render(
      <Wrap>
        <PlaceCard {...baseProps} />
      </Wrap>,
    );
    expect(screen.getByText('Fushimi Inari')).toBeInTheDocument();
    expect(screen.getByTestId('place-rating-p1')).toHaveTextContent('4.8');
    expect(screen.getByTestId('place-rating-p1')).toHaveTextContent('Amap');
    // Type, cost and duration share one "a · b · c" line.
    expect(screen.getByText(/Attraction/)).toBeInTheDocument();
  });

  it('hides a rating no map service returned', () => {
    const { ratingSource: _s, ...modelRated } = samplePlace;
    render(
      <Wrap>
        <PlaceCard {...baseProps} place={modelRated} />
      </Wrap>,
    );
    expect(screen.queryByTestId('place-rating-p1')).toBeNull();
  });

  it('shows the running index +1', () => {
    render(
      <Wrap>
        <PlaceCard {...baseProps} index={2} />
      </Wrap>,
    );
    expect(screen.getByText('3')).toBeInTheDocument();
  });

  it('fires onSelect when clicked', () => {
    let clicked = false;
    render(
      <Wrap>
        <PlaceCard
          {...baseProps}
          onSelect={() => {
            clicked = true;
          }}
        />
      </Wrap>,
    );
    fireEvent.click(screen.getByTestId('place-card-p1'));
    expect(clicked).toBe(true);
  });

  it('shows the selected style class when isSelected', () => {
    const { rerender } = render(
      <Wrap>
        <PlaceCard {...baseProps} />
      </Wrap>,
    );
    expect(screen.getByTestId('place-card-p1').className).not.toContain('border-accent');
    rerender(
      <Wrap>
        <PlaceCard {...baseProps} isSelected={true} />
      </Wrap>,
    );
    expect(screen.getByTestId('place-card-p1').className).toContain('border-accent');
  });

  it('renders delete button only when onDelete is supplied', () => {
    const { rerender } = render(
      <Wrap>
        <PlaceCard {...baseProps} />
      </Wrap>,
    );
    fireEvent.click(screen.getByTestId('place-more-p1')); // delete lives under "···" (plan item 48)
    expect(screen.queryByTestId('place-delete-p1')).toBeNull();
    rerender(
      <Wrap>
        <PlaceCard {...baseProps} onDelete={() => {}} />
      </Wrap>,
    );
    expect(screen.getByTestId('place-delete-p1')).toBeInTheDocument();
  });

  it('does not bubble click when delete is pressed', () => {
    let cardClicks = 0;
    let deleteClicks = 0;
    render(
      <Wrap>
        <PlaceCard
          {...baseProps}
          onSelect={() => {
            cardClicks++;
          }}
          onDelete={() => {
            deleteClicks++;
          }}
        />
      </Wrap>,
    );
    fireEvent.click(screen.getByTestId('place-more-p1'));
    fireEvent.click(screen.getByTestId('place-delete-p1'));
    expect(deleteClicks).toBe(1);
    expect(cardClicks).toBe(0);
    expect(screen.queryByTestId('place-menu-p1')).toBeNull(); // the menu closes after an action
  });

  it('"Move to" under "···" picks another day (periods change by dragging)', () => {
    let nextDay: number | null = null;
    render(
      <Wrap>
        <PlaceCard
          {...baseProps}
          dayNumber={1}
          dayNumbers={[1, 2, 3]}
          onMoveToDay={d => {
            nextDay = d;
          }}
        />
      </Wrap>,
    );
    fireEvent.click(screen.getByTestId('place-more-p1'));
    const picker = screen.getByTestId('place-day-p1') as HTMLSelectElement;
    expect(picker.value).toBe('1');
    expect([...picker.options].map(o => o.textContent)).toEqual(['Day 1', 'Day 2', 'Day 3']);
    fireEvent.change(picker, { target: { value: '3' } });
    expect(nextDay).toBe(3);
  });

  it('one row of buttons outside (replace, ···); image left only when there is one; the photo or the note opens the details', () => {
    const place = { ...baseProps.place, aiNote: 'A long note about the place that goes on and on.', imageUrl: '' };
    const { rerender } = render(
      <Wrap>
        <PlaceCard {...baseProps} place={place} onReplace={() => {}} onToggleLock={() => {}} onDelete={() => {}} />
      </Wrap>,
    );
    const actions = screen.getByTestId('place-actions-p1');
    expect(actions.querySelectorAll(':scope > button, :scope > div > button').length).toBe(2);
    expect(screen.getByTestId('place-map-link-p1')).toBeInTheDocument(); // the map link is on the card itself, not in the menu
    expect(screen.queryByTestId('place-thumb-p1')).toBeNull(); // no image, no empty box
    expect(screen.getByTestId('place-note-p1').className).toMatch(/truncate/);
    fireEvent.click(screen.getByTestId('place-note-p1'));
    expect(screen.getByTestId('place-details-p1')).toHaveTextContent('A long note about the place');
    rerender(
      <Wrap>
        <PlaceCard {...baseProps} place={{ ...place, imageUrl: 'https://example.com/a.jpg' }} />
      </Wrap>,
    );
    expect(screen.getByTestId('place-thumb-p1').className).toMatch(/w-24 h-24/);
    // Details are open (from the note click above): the photo click closes them, the next one opens the large photo.
    fireEvent.click(screen.getByTestId('place-thumb-p1'));
    expect(screen.queryByTestId('place-details-p1')).toBeNull();
    fireEvent.click(screen.getByTestId('place-thumb-p1'));
    expect(screen.getByTestId('place-photo-p1')).toBeInTheDocument();
  });

  it('export / print mode has no buttons and no grip', () => {
    render(
      <Wrap>
        <PlaceCard {...baseProps} hideActions onDelete={() => {}} />
      </Wrap>,
    );
    expect(screen.queryByTestId('place-actions-p1')).toBeNull();
    expect(screen.queryByTestId('place-drag-p1')).toBeNull();
  });

  it('the meta line shows the stay duration, and opening hours only in the details (two different strings)', () => {
    render(
      <Wrap>
        <PlaceCard {...baseProps} place={{ ...baseProps.place, duration: 90, openingHours: 'Mo-Su 09:00-17:00', aiNote: 'n' }} />
      </Wrap>,
    );
    expect(screen.getByTestId('place-card-p1').textContent).toMatch(/1\.5h/);
    expect(screen.getByTestId('place-card-p1').textContent).not.toMatch(/Hours:/);
    fireEvent.click(screen.getByTestId('place-note-p1'));
    expect(screen.getByTestId('place-details-p1').textContent).toMatch(/Hours: Mo-Su 09:00-17:00/);
  });
});
