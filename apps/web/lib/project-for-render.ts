import { cache } from 'react';
import { API_ROUTES } from '@cog/contracts';
import { load } from '@cog/design-system';
import { apiAsCaller } from './api';

// React shares this read only within the current server render, never across users.
export const projectForRender = cache(async (projectId: string) =>
  load(await apiAsCaller(), API_ROUTES.getProject, { params: { projectId } }),
);
