import { afterEach, expect, it, vi } from 'vitest';
import { createCommandContext } from '../context.js';
import { resolveOwnerAuthority, withOwnerSession } from '../owner-vault-access.js';
import * as github from '../../domain/services/github-ops.service.js';
import * as googleSetup from '../../domain/services/cloud-prepare.execute.js';
import * as browser from '../../adapters/providers/gcp/google-browser-signin.js';

afterEach(()=>{vi.restoreAllMocks();vi.unstubAllGlobals();});
it('prompts for the verified human when default credentials belong to CI, then reuses that sign-in only within the command',async()=>{
  vi.spyOn(github,'getGitHubAdapter').mockReturnValue({adapter:{getRepository:async()=>({full_name:'example/site',id:42})}} as unknown as ReturnType<typeof github.getGitHubAdapter>);
  vi.spyOn(googleSetup,'getExistingAdminAccessToken').mockResolvedValue('ci-token');
  vi.spyOn(browser,'configuredGoogleOAuthClient').mockReturnValue({clientId:'fixture'});
  const human=vi.spyOn(browser,'signInWithGoogle').mockResolvedValue('owner-token');
  vi.stubGlobal('fetch',vi.fn(async (_url: string, options: RequestInit)=>{
    const auth=new Headers(options.headers).get('Authorization');
    return Response.json({email:auth==='Bearer ci-token'?'deploy@fixture.iam.gserviceaccount.com':'owner@example.org',sub:'1234567',email_verified:true});
  }));
  const scope={project:'site',repository:'example/site',target:{provider:'gcp',project:'my-project'} as const};
  await withOwnerSession(async()=>{
    for(let call=0;call<2;call++) expect(await resolveOwnerAuthority(createCommandContext(),scope)).toMatchObject({principal:'owner@example.org',googleToken:'owner-token'});
  });
  expect(human).toHaveBeenCalledTimes(1);
});
