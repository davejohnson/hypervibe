import { expect, it, vi } from 'vitest';
import { readGoogleProjectManagementAccess } from '../gcp-project-management-access.js';

const input = { project: 'project-host', deployment: 'deploy@project.example', runtime: 'app@project.example',
  token: 'fixture', storage: true, queues: true };

it.each(['correct', 'wrong project', 'conditional storage grant', 'disabled queue', 'unknown access'])(
  'checks the clone’s exact project and native add-on permissions (%s)', async scenario => {
    const read = vi.fn<typeof fetch>(async (url, options) => {
      const end = String(url).split('/').at(-1)!;
      if (end === input.project) return Response.json({ projectId: scenario === 'wrong project' ? 'other' : input.project, name: 'projects/123', state: 'ACTIVE' });
      if (end === '123:getIamPolicy') {
        expect(options?.method).toBe('POST');
        if (scenario === 'unknown access') return new Response(null, { status: 403 });
        return Response.json({ bindings: [
          { role: 'roles/storage.admin', members: ['serviceAccount:' + input.deployment], ...(scenario === 'conditional storage grant' && { condition: { expression: 'false' } }) },
          { role: 'roles/pubsub.editor', members: ['serviceAccount:' + input.deployment] },
          ...['publisher', 'subscriber'].map(role => ({ role: 'roles/pubsub.' + role, members: ['serviceAccount:' + input.runtime] })),
        ] });
      }
      return Response.json({ name: 'projects/123/services/' + end, state: scenario === 'disabled queue' && end === 'pubsub.googleapis.com' ? 'DISABLED' : 'ENABLED' });
    });
    expect(await readGoogleProjectManagementAccess(input, read)).toEqual({
      storage: ['correct', 'disabled queue'].includes(scenario), queues: ['correct', 'conditional storage grant'].includes(scenario),
    });
  });

it('requires distinct Google release, runtime and deployment accounts for the team store', async () => {
  const {readGoogleProjectOperator} = await import('../gcp-project-operator.js');
  const project = 'site-project', release = 'hypervibe-release@site-project.iam.gserviceaccount.com', deployment = 'deploy@site-project.iam.gserviceaccount.com';
  const read = vi.fn<typeof fetch>();
  await expect(readGoogleProjectOperator(project, '123', release, deployment, 'token', read)).rejects.toThrow(/distinct/);
  await expect(readGoogleProjectOperator(project, '123', deployment, deployment, 'token', read)).rejects.toThrow(/distinct/);
  expect(read).not.toHaveBeenCalled();
  read.mockImplementation(async url => {
    const resource = String(url).split('/v1/')[1]!;
    if (resource.includes('/services/')) return Response.json({name:resource,state:'DISABLED'});
    const email = resource.split('/').at(-1);
    return Response.json({name:resource, email, projectId:project, uniqueId: email === deployment ? '111111' : '222222'});
  });
  expect(await readGoogleProjectOperator(project, '123', deployment, 'app@site-project.iam.gserviceaccount.com', 'token', read)).toMatchObject({
    apiEnabled:false, identities:{deployment:{id:'111111',email:deployment}, runtime:{id:'222222'}}});
});
