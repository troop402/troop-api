import fs from 'node:fs';

function loadJsonPolicy(relPathFromRoot) {
  const url = new URL(`../../${relPathFromRoot}`, import.meta.url);
  return JSON.parse(fs.readFileSync(url, 'utf8'));
}

export const CACHE_POLICY = Object.freeze(loadJsonPolicy('config/cache-policy.json'));
export const SECURITY_POLICY = Object.freeze(loadJsonPolicy('config/security-policy.json'));

function getCapabilityMap(policy = SECURITY_POLICY) {
  const map = new Map();
  for (const cap of (policy?.capabilities || [])) {
    if (cap?.key) map.set(cap.key, cap);
  }
  return map;
}

/**
 * Evaluate the 4-tier app capabilities for a user record strictly from config/security-policy.json
 * combined with live TroopWebHost Task-Role mappings (Menu_Item_ID=46073).
 */
export function evaluateCapabilitiesFromPolicy(userRecord, securityMaps, policy = SECURITY_POLICY) {
  if (!userRecord) {
    return { canView: false, canDrive: false, canCoordinate: false, canAdmin: false };
  }

  const roles = Array.isArray(userRecord.roles) ? userRecord.roles : [];
  const roleSetLower = new Set(roles.map((r) => String(r).toLowerCase()));
  const rolesByTask = securityMaps?.rolesByTask instanceof Map ? securityMaps.rolesByTask : new Map();
  const capDefs = getCapabilityMap(policy);

  const hasAnyRole = (roleNames = []) => roleNames.some((r) => roleSetLower.has(String(r).toLowerCase()));
  const hasAnyTask = (taskNames = []) => taskNames.some((taskName) => {
    const allowed = rolesByTask.get(String(taskName).toLowerCase());
    if (!allowed || allowed.size === 0) return false;
    for (const r of allowed) {
      if (roleSetLower.has(String(r).toLowerCase())) return true;
    }
    return false;
  });

  const adminDef = capDefs.get('canAdmin') || { twhRoles: ['Site Administrator'] };
  const coordDef = capDefs.get('canCoordinate') || { twhTasks: ['Maintain Events'] };
  const driveDef = capDefs.get('canDrive') || { twhTasks: ['Sign Myself Up For Events'], requiresAdult: true, fallbackCapabilities: ['canCoordinate'] };

  const canView = true;
  const canAdmin = hasAnyRole(adminDef.twhRoles || []);
  const canCoordinate = hasAnyTask(coordDef.twhTasks || []);

  const rawByKey = { canView, canAdmin, canCoordinate };
  const driveFallbackOk = (driveDef.fallbackCapabilities || []).some((k) => Boolean(rawByKey[k]));
  const driveTaskOk = hasAnyTask(driveDef.twhTasks || []);
  const adultOk = driveDef.requiresAdult === false ? true : Boolean(userRecord.isAdult);
  const canDrive = adultOk && (driveTaskOk || driveFallbackOk);

  return { canView, canDrive, canCoordinate, canAdmin };
}

/**
 * Build a read-only reporting view of config/security-policy.json joined with live
 * TWH permissions (45973) and task-role mappings (46073) for the Admin Roles & Access tab.
 */
export function buildSecurityPolicyReport(securityMaps, rosterSummary, policy = SECURITY_POLICY) {
  const rolesByTask = securityMaps?.rolesByTask instanceof Map ? securityMaps.rolesByTask : new Map();
  const tasksByRole = securityMaps?.tasksByRole instanceof Map ? securityMaps.tasksByRole : new Map();
  const usersByUserId = securityMaps?.usersByUserId instanceof Map ? securityMaps.usersByUserId : new Map();
  const allUsers = Array.from(usersByUserId.values());

  // Collect canonical role labels preserving original TWH casing
  const roleLabelByLower = new Map();
  const registerRoleLabel = (name) => {
    const clean = String(name || '').trim();
    if (!clean) return;
    const key = clean.toLowerCase();
    if (!roleLabelByLower.has(key)) roleLabelByLower.set(key, clean);
  };

  for (const rKey of tasksByRole.keys()) registerRoleLabel(rKey);
  for (const cap of (policy?.capabilities || [])) {
    for (const r of (cap.twhRoles || [])) registerRoleLabel(r);
  }
  for (const allowedSet of rolesByTask.values()) {
    for (const r of allowedSet) registerRoleLabel(r);
  }
  for (const u of allUsers) {
    for (const r of (u.roles || [])) registerRoleLabel(r);
  }

  // Better casing: overwrite lowercase keys from tasksByRole when we have real casing from allowedSet/users
  for (const allowedSet of rolesByTask.values()) {
    for (const r of allowedSet) {
      const clean = String(r || '').trim();
      if (clean) roleLabelByLower.set(clean.toLowerCase(), clean);
    }
  }
  for (const u of allUsers) {
    for (const r of (u.roles || [])) {
      const clean = String(r || '').trim();
      if (clean) roleLabelByLower.set(clean.toLowerCase(), clean);
    }
  }
  for (const cap of (policy?.capabilities || [])) {
    for (const r of (cap.twhRoles || [])) {
      const clean = String(r || '').trim();
      if (clean) roleLabelByLower.set(clean.toLowerCase(), clean);
    }
  }

  const getRolesForTasks = (taskNames = []) => {
    const out = new Set();
    for (const task of taskNames) {
      const allowed = rolesByTask.get(String(task).toLowerCase());
      if (!allowed) continue;
      for (const r of allowed) {
        const clean = String(r || '').trim();
        if (clean) out.add(roleLabelByLower.get(clean.toLowerCase()) || clean);
      }
    }
    return Array.from(out).sort((a, b) => a.localeCompare(b));
  };

  const capDefs = getCapabilityMap(policy);
  const resolvedRolesByCap = {
    canAdmin: Array.from(new Set((capDefs.get('canAdmin')?.twhRoles || []).map((r) => roleLabelByLower.get(r.toLowerCase()) || r))),
    canCoordinate: getRolesForTasks(capDefs.get('canCoordinate')?.twhTasks || []),
    canDrive: Array.from(new Set([
      ...getRolesForTasks(capDefs.get('canDrive')?.twhTasks || []),
      ...((capDefs.get('canDrive')?.fallbackCapabilities || []).includes('canCoordinate')
        ? getRolesForTasks(capDefs.get('canCoordinate')?.twhTasks || [])
        : []),
    ])).sort((a, b) => a.localeCompare(b)),
    canView: ['Any authenticated TWH account'],
  };

  // Evaluate member counts from live security users
  const capCounts = { canAdmin: 0, canCoordinate: 0, canDrive: 0, canView: 0 };
  const roleStats = new Map();
  const ensureRoleStat = (roleLower) => {
    if (!roleStats.has(roleLower)) {
      roleStats.set(roleLower, { memberCount: 0, adultMemberCount: 0, scoutMemberCount: 0 });
    }
    return roleStats.get(roleLower);
  };

  for (const u of allUsers) {
    const caps = evaluateCapabilitiesFromPolicy(u, securityMaps, policy);
    if (caps.canAdmin) capCounts.canAdmin += 1;
    if (caps.canCoordinate) capCounts.canCoordinate += 1;
    if (caps.canDrive) capCounts.canDrive += 1;
    if (caps.canView) capCounts.canView += 1;

    const seenRoles = new Set();
    for (const r of (u.roles || [])) {
      const rl = String(r || '').trim().toLowerCase();
      if (!rl || seenRoles.has(rl)) continue;
      seenRoles.add(rl);
      const st = ensureRoleStat(rl);
      st.memberCount += 1;
      if (u.isAdult) st.adultMemberCount += 1;
      else st.scoutMemberCount += 1;
    }
  }

  const ruleLabelFor = (cap) => {
    if (cap.ruleType === 'twh_role') return `TWH Role: ${(cap.twhRoles || []).join(', ')}`;
    if (cap.ruleType === 'twh_task') return `TWH Task: ${(cap.twhTasks || []).join(', ')}`;
    if (cap.ruleType === 'adult_with_task_or_coordinator') {
      const tasks = (cap.twhTasks || []).join(', ');
      return `Adult + TWH Task "${tasks}" (or Coordinator)`;
    }
    return 'Any authenticated TWH user';
  };

  const capabilities = (policy?.capabilities || []).map((cap) => ({
    key: cap.key,
    roleKey: cap.roleKey,
    label: cap.label,
    ruleType: cap.ruleType,
    ruleLabel: ruleLabelFor(cap),
    twhRoles: cap.twhRoles || [],
    twhTasks: cap.twhTasks || [],
    requiresAdult: Boolean(cap.requiresAdult),
    resolvedTwhRoles: resolvedRolesByCap[cap.key] || [],
    memberCount: capCounts[cap.key] || 0,
    summary: cap.summary || '',
    grants: Array.isArray(cap.grants) ? cap.grants : [],
  }));

  const appTasksTracked = Array.from(new Set(
    (policy?.capabilities || []).flatMap((c) => c.twhTasks || []),
  ));
  const tierScore = (granted) => {
    if (granted.includes('canAdmin')) return 4;
    if (granted.includes('canCoordinate')) return 3;
    if (granted.includes('canDrive')) return 2;
    return 1;
  };

  const twhRoles = [];
  for (const [roleLower, roleName] of roleLabelByLower.entries()) {
    const taskSet = tasksByRole.get(roleLower) || new Set();
    const st = roleStats.get(roleLower) || { memberCount: 0, adultMemberCount: 0, scoutMemberCount: 0 };
    const matchingAppTasks = appTasksTracked.filter((t) => taskSet.has(t) || Array.from(taskSet).some((x) => x.toLowerCase() === t.toLowerCase()));
    const adminDef = capDefs.get('canAdmin') || { twhRoles: ['Site Administrator'] };
    const coordDef = capDefs.get('canCoordinate') || { twhTasks: ['Maintain Events'] };
    const driveDef = capDefs.get('canDrive') || { twhTasks: ['Sign Myself Up For Events'], requiresAdult: true };

    const grantsAdmin = (adminDef.twhRoles || []).some((r) => r.toLowerCase() === roleLower);
    const grantsCoord = (coordDef.twhTasks || []).some((t) => matchingAppTasks.some((mt) => mt.toLowerCase() === t.toLowerCase()));
    const grantsDrive = grantsCoord || (driveDef.twhTasks || []).some((t) => matchingAppTasks.some((mt) => mt.toLowerCase() === t.toLowerCase()));

    const grantedCapabilities = [];
    if (grantsAdmin) grantedCapabilities.push('canAdmin');
    if (grantsCoord) grantedCapabilities.push('canCoordinate');
    if (grantsDrive) grantedCapabilities.push('canDrive');
    grantedCapabilities.push('canView');

    twhRoles.push({
      role: roleName,
      memberCount: st.memberCount,
      adultMemberCount: st.adultMemberCount,
      scoutMemberCount: st.scoutMemberCount,
      grantedCapabilities,
      driveRequiresAdult: Boolean(grantsDrive && driveDef.requiresAdult !== false),
      matchingAppTasks,
      totalTwhTaskCount: taskSet.size,
    });
  }

  twhRoles.sort((a, b) => (
    tierScore(b.grantedCapabilities) - tierScore(a.grantedCapabilities)
    || b.memberCount - a.memberCount
    || a.role.localeCompare(b.role)
  ));

  return {
    configFile: policy?.configFile || 'config/security-policy.json',
    version: policy?.version || 1,
    description: policy?.description || '',
    sources: policy?.sources || { userPermissionsMenuItemId: 45973, taskRoleMenuItemId: 46073 },
    totalTwhAccounts: allUsers.length,
    totalRosterMembers: Array.isArray(rosterSummary?.members) ? rosterSummary.members.length : 0,
    totalDistinctRoles: twhRoles.length,
    capabilities,
    twhRoles,
  };
}
