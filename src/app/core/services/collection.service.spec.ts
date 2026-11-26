import { describe, expect, it, vi } from 'vitest';
import { TestBed } from '@angular/core/testing';
import type { Collection } from '../models/types';
import { CollectionService } from './collection.service';
import { BookRepository } from './storage/book.repository';
import { CollectionRepository } from './storage/collection.repository';

const FOLDER: Collection = { id: 'c1', name: 'Folder', createdAt: 1, updatedAt: 1 };

describe('CollectionService.exists', () => {
    it('is true for a stored collection and false for one that is not', async () => {
        TestBed.configureTestingModule({
            providers: [
                { provide: BookRepository, useValue: {} },
                { provide: CollectionRepository, useValue: { get: vi.fn(async (id: string) => (id === FOLDER.id ? FOLDER : undefined)) } },
            ],
        });
        const service = TestBed.inject(CollectionService);

        await expect(service.exists(FOLDER.id)).resolves.toBe(true);
        await expect(service.exists('gone')).resolves.toBe(false);
    });
});
