import './helpers/isolate-env.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, before, describe, it } from 'node:test';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

describe('Driver comment parsing unit test', () => {
  it('correctly matches scouts and adult passengers, and calculates open seats', async () => {
    const { parseDriverComments } = await import('../src/twh/comment-bridge.js');

    const drivers = [
      {
        name: 'Alden, Beth',
        attending: 'Y',
        seats: 4,
        comment: 'driving myself, Chloe, Claire Abbott, Rachel Sloan',
      },
      {
        name: 'Baker, Dana',
        attending: 'Y',
        seats: 5,
        comment: 'Dana, Chris & Nora and 2 more',
      },
      {
        name: 'Cooper, Paul',
        attending: 'Y',
        seats: 4,
        comment: '',
      },
    ];

    const scouts = [
      { name: 'Abbott, Claire', patrol: 'Gator' },
      { name: 'Alden, Chloe', patrol: 'Dragon' },
      { name: 'Sloan, Rachel', patrol: 'Dragon' },
      { name: 'Baker, Nora', patrol: 'Falcon' },
      { name: 'Smith, John', patrol: 'Gator' },
    ];

    const adults = [
      { name: 'Alden, Beth', leadership: 'Committee Chair' },
      { name: 'Baker, Dana', leadership: 'Scoutmaster' },
      { name: 'Baker, Chris', leadership: 'Assistant Scoutmaster' },
      { name: 'Cooper, Paul', leadership: 'Committee Member' },
    ];

    const result = parseDriverComments(drivers, scouts, adults);

    assert.equal(result.adultRidersCount, 1); // Chris Baker is riding
    assert.equal(result.assignedScoutsCount, 4); // Claire, Chloe, Rachel, Nora

    // Check Beth's vehicle (4 seatbelts - 1 driver - 3 scouts = 0 open seats)
    const beth = result.enrichedDrivers.find((d) => d.name === 'Alden, Beth');
    assert.equal(beth.claimedScouts.length, 3);
    assert.equal(beth.openSeats, 0);

    // Check Dana's vehicle with explicit "and 2 more"
    const dana = result.enrichedDrivers.find((d) => d.name === 'Baker, Dana');
    assert.equal(dana.claimedScouts.length, 1);
    assert.equal(dana.claimedAdults.length, 1);
    assert.equal(dana.openSeats, 2);

    // Check Paul's vehicle (4 seatbelts - 1 driver = 3 available passenger seats)
    const paul = result.enrichedDrivers.find((d) => d.name === 'Cooper, Paul');
    assert.equal(paul.openSeats, 3);

    // Check scout ride status
    const claire = result.enrichedScouts.find((s) => s.name === 'Abbott, Claire');
    assert.equal(claire.assignedDriver, 'Alden, Beth');
    assert.equal(claire.rideStatus, 'confirmed');

    const john = result.enrichedScouts.find((s) => s.name === 'Smith, John');
    assert.equal(john.assignedDriver, null);
    assert.equal(john.rideStatus, 'unassigned');
  });

  it('detects first-name collisions, refuses blind assignments, and logs clarificationsNeeded', async () => {
    const { parseDriverComments } = await import('../src/twh/comment-bridge.js');

    const drivers = [
      {
        name: 'Clark, Diane',
        attending: 'Y',
        seats: 5,
        comment: 'Diane, Maya, Zoe, and 2 open spots',
      },
    ];

    const scouts = [
      { name: 'Larson, Maya', patrol: 'Dragon' },
      { name: 'Patel, Maya', patrol: 'Gator' },
      { name: 'Larson, Zoe', patrol: 'Dragon' },
      { name: 'Ross, Zoe', patrol: 'Falcon' },
    ];

    const adults = [
      { name: 'Clark, Diane', leadership: 'Committee Member' },
    ];

    const result = parseDriverComments(drivers, scouts, adults);

    // Collision should refuse blind assignment
    assert.equal(result.assignedScoutsCount, 0);
    assert.equal(result.clarificationsNeeded.length, 2);

    const mayaClarification = result.clarificationsNeeded.find((c) => c.token === 'maya');
    assert.ok(mayaClarification);
    assert.equal(mayaClarification.driverName, 'Clark, Diane');
    assert.equal(mayaClarification.candidates.length, 2);
    assert.ok(mayaClarification.candidates.includes('Maya Larson'));
    assert.ok(mayaClarification.candidates.includes('Maya Patel'));

    const maya1 = result.enrichedScouts.find((s) => s.name === 'Larson, Maya');
    assert.equal(maya1.assignedDriver, null);
    assert.equal(maya1.rideStatus, 'ambiguous');
    assert.match(maya1.rideNote, /Clark, Diane/);

    const zoe1 = result.enrichedScouts.find((s) => s.name === 'Ross, Zoe');
    assert.equal(zoe1.assignedDriver, null);
    assert.equal(zoe1.rideStatus, 'ambiguous');

    const driver = result.enrichedDrivers[0];
    assert.equal(driver.ambiguousNotes.length, 2);
    assert.equal(driver.claimedScouts.length, 0);
    // Open seats should honor explicit note "and 2 open spots"
    assert.equal(driver.openSeats, 2);
  });

  it('resolves family matches and full-name disambiguation when multiple scouts share first names', async () => {
    const { parseDriverComments } = await import('../src/twh/comment-bridge.js');

    const drivers = [
      {
        name: 'Reed, Valerie',
        attending: 'Y',
        seats: 4,
        comment: 'Driving Jordan',
      },
      {
        name: 'Parker, Hannah',
        attending: 'Y',
        seats: 4,
        comment: 'Hannah, Maddie Carter',
      },
    ];

    const scouts = [
      { name: 'Reed, Jordan', patrol: 'Falcon' },
      { name: 'Stone, JorDan', patrol: 'Dragon' },
      { name: 'Carter, Maddie', patrol: 'Gator' },
      { name: 'Klein, Maddie', patrol: 'Falcon' },
    ];

    const adults = [
      { name: 'Reed, Valerie', leadership: 'Adult' },
      { name: 'Parker, Hannah', leadership: 'Adult' },
    ];

    const result = parseDriverComments(drivers, scouts, adults);

    // Jordan Reed resolved via family match with driver Valerie Reed
    const jordanReed = result.enrichedScouts.find((s) => s.name === 'Reed, Jordan');
    assert.equal(jordanReed.assignedDriver, 'Reed, Valerie');
    assert.equal(jordanReed.rideStatus, 'family_match');

    // JorDan Stone left unassigned and NOT ambiguous (since driver matched family)
    const jordanStone = result.enrichedScouts.find((s) => s.name === 'Stone, JorDan');
    assert.equal(jordanStone.assignedDriver, null);
    assert.equal(jordanStone.rideStatus, 'unassigned');

    // Maddie Carter resolved via full-name match in comment
    const maddieCarter = result.enrichedScouts.find((s) => s.name === 'Carter, Maddie');
    assert.equal(maddieCarter.assignedDriver, 'Parker, Hannah');
    assert.equal(maddieCarter.rideStatus, 'confirmed');

    // Maddie Klein left unassigned
    const maddieKlein = result.enrichedScouts.find((s) => s.name === 'Klein, Maddie');
    assert.equal(maddieKlein.assignedDriver, null);
    assert.equal(maddieKlein.rideStatus, 'unassigned');

    // No clarifications needed because both were successfully resolved
    assert.equal(result.clarificationsNeeded.length, 0);
  });

  it('prioritizes authoritative connected scouts over surnames when disambiguating ambiguous rider first names', async () => {
    const { parseDriverComments } = await import('../src/twh/comment-bridge.js');

    const drivers = [
      {
        name: 'Lin, Grace',
        attending: 'Y',
        seats: 4,
        comment: 'Taking Kira',
        relatedScouts: [
          { name: 'Roy, Kira', displayName: 'Kira Roy', relationship: 'Parent' },
        ],
      },
      {
        name: 'Cooper, Paul',
        attending: 'Y',
        seats: 4,
        comment: 'Driving Farah',
        relatedScouts: [
          { name: 'Grant, Farah', displayName: 'Farah Grant', relationship: 'Parent' },
        ],
      },
    ];

    const scouts = [
      { name: 'Roy, Kira', patrol: 'Falcon' },
      { name: 'Smith, Kira', patrol: 'Dragon' },
    ];

    const adults = [
      { name: 'Lin, Grace', leadership: 'Adult' },
      { name: 'Cooper, Paul', leadership: 'Adult' },
    ];

    const rosterMembers = [
      { name: 'Grant, Farah', isAdult: false, patrol: 'Falcon' },
    ];

    const result = parseDriverComments(drivers, scouts, adults, rosterMembers);

    // Kira Roy resolved via authoritative relationship with driver Grace Lin despite different surnames
    const kiraRoy = result.enrichedScouts.find((s) => s.name === 'Roy, Kira');
    assert.equal(kiraRoy.assignedDriver, 'Lin, Grace');
    assert.equal(kiraRoy.rideStatus, 'family_match');

    // Kira Smith left unassigned and NOT flagged as ambiguous collision for Grace
    const kiraSmith = result.enrichedScouts.find((s) => s.name === 'Smith, Kira');
    assert.equal(kiraSmith.assignedDriver, null);
    assert.equal(kiraSmith.rideStatus, 'unassigned');

    // Farah Grant resolved as non-attending roster scout for Paul Cooper despite different surnames
    const driverCooper = result.enrichedDrivers.find((d) => d.name === 'Cooper, Paul');
    const farahClaim = driverCooper.claimedScouts.find((s) => s.name === 'Farah Grant' || s.originalName === 'Grant, Farah');
    assert.ok(farahClaim, 'Farah Grant should be matched to Paul Cooper');
    assert.equal(farahClaim.notAttending, true);

    // No clarifications needed because both were successfully resolved via official connections
    assert.equal(result.clarificationsNeeded.length, 0);
  });

  it('resolves adult nicknames, prevents token re-use, and handles capacity', async () => {
    const { parseDriverComments } = await import('../src/twh/comment-bridge.js');

    const drivers = [
      {
        name: 'Reed, Valerie',
        attending: 'Y',
        seats: 4,
        comment: 'Valerie, Tom, Hannah, Jordan',
      },
    ];

    const scouts = [
      { name: 'Reed, Hannah', patrol: 'Gator' },
      { name: 'Reed, Jordan', patrol: 'Falcon' },
    ];

    const adults = [
      { name: 'Reed, Valerie', leadership: 'Adult' },
      { name: 'Reed, Thomas', leadership: 'Adult' },
      { name: 'Parker, Hannah', leadership: 'Adult' },
    ];

    const result = parseDriverComments(drivers, scouts, adults);

    const driver = result.enrichedDrivers[0];
    assert.equal(driver.claimedScouts.length, 2);
    assert.equal(driver.claimedAdults.length, 1);
    assert.equal(driver.claimedAdults[0], 'Thomas Reed');
    // Hannah token was consumed by Hannah Reed, so Hannah Parker was not claimed
    assert.ok(!driver.claimedAdults.includes('Hannah Parker'));
    // 4 seatbelts total - 1 driver - 2 scouts - 1 adult = 0 open seats
    assert.equal(driver.openSeats, 0);
  });

  it('intelligently parses discrete TO and FROM structured driver comments with split capacities and riders', async () => {
    const { parseDriverComments } = await import('../src/twh/comment-bridge.js');

    const drivers = [
      {
        name: 'Keller, Sam',
        attending: 'Y',
        seats: 4,
        drivingToFrom: 'Both',
        comment: 'TO (3 seats): Taking Iris Keller, Julia Palmer. FROM (1 seats): Taking Julia Palmer. Arriving late Friday.',
      },
    ];

    const scouts = [
      { name: 'Keller, Iris', patrol: 'Dragon' },
      { name: 'Palmer, Julia', patrol: 'Falcon' },
      { name: 'Larson, Maya', patrol: 'Dragon' },
    ];

    const adults = [
      { name: 'Keller, Sam', leadership: 'Adult' },
    ];

    const result = parseDriverComments(drivers, scouts, adults);

    const driver = result.enrichedDrivers[0];
    assert.equal(driver.toSeats, 3);
    assert.equal(driver.fromSeats, 1);
    assert.equal(driver.cleanNote, 'Arriving late Friday.');

    assert.equal(driver.claimedScoutsTo.length, 2);
    assert.ok(driver.claimedScoutsTo.some((s) => s.name === 'Iris Keller'));
    assert.ok(driver.claimedScoutsTo.some((s) => s.name === 'Julia Palmer'));

    assert.equal(driver.claimedScoutsFrom.length, 1);
    assert.equal(driver.claimedScoutsFrom[0].name, 'Julia Palmer');

    const iris = result.enrichedScouts.find((s) => s.name === 'Keller, Iris');
    assert.equal(iris.assignedDriverTo, 'Keller, Sam');
    assert.equal(iris.assignedDriverFrom, null);
    assert.equal(iris.rideDirection, 'To');

    const julia = result.enrichedScouts.find((s) => s.name === 'Palmer, Julia');
    assert.equal(julia.assignedDriverTo, 'Keller, Sam');
    assert.equal(julia.assignedDriverFrom, 'Keller, Sam');
    assert.equal(julia.rideDirection, 'Both');

    const maya = result.enrichedScouts.find((s) => s.name === 'Larson, Maya');
    assert.equal(maya.assignedDriverTo, null);
    assert.equal(maya.assignedDriverFrom, null);
    assert.equal(maya.rideDirection, 'None');
  });

  it('parses compact Both (seats) comments and preserves custom notes', async () => {
    const { parseDriverComments } = await import('../src/twh/comment-bridge.js');

    const drivers = [
      {
        name: 'Simone, Jason',
        attending: 'Y',
        seats: 3,
        drivingToFrom: 'Both',
        comment: 'Both (2): Iris Keller, Julia Palmer. Leaving at 6am.',
      },
    ];

    const scouts = [
      { name: 'Keller, Iris', patrol: 'Dragon' },
      { name: 'Palmer, Julia', patrol: 'Falcon' },
    ];

    const adults = [
      { name: 'Simone, Jason', leadership: 'Adult' },
    ];

    const result = parseDriverComments(drivers, scouts, adults);
    const driver = result.enrichedDrivers[0];
    assert.equal(driver.toSeats, 2);
    assert.equal(driver.fromSeats, 2);
    assert.equal(driver.cleanNote, 'Leaving at 6am.');
    assert.equal(driver.claimedScoutsTo.length, 2);
    assert.equal(driver.claimedScoutsFrom.length, 2);
  });

  it('parses factored Both (seats) with discrete TO/FROM additions', async () => {
    const { parseDriverComments } = await import('../src/twh/comment-bridge.js');

    const drivers = [
      {
        name: 'Simone, Jason',
        attending: 'Y',
        seats: 4,
        drivingToFrom: 'Both',
        comment: 'Both (4): Iris Keller. TO: Julia Palmer. Arriving Friday night.',
      },
    ];

    const scouts = [
      { name: 'Keller, Iris', patrol: 'Dragon' },
      { name: 'Palmer, Julia', patrol: 'Falcon' },
    ];

    const adults = [
      { name: 'Simone, Jason', leadership: 'Adult' },
    ];

    const result = parseDriverComments(drivers, scouts, adults);
    const driver = result.enrichedDrivers[0];
    assert.equal(driver.toSeats, 4);
    assert.equal(driver.fromSeats, 4);
    assert.equal(driver.cleanNote, 'Arriving Friday night.');
    // Iris rode both ways (from Both block), Julia rode TO only (from TO block)
    assert.equal(driver.claimedScoutsTo.length, 2);
    assert.equal(driver.claimedScoutsFrom.length, 1);
    assert.equal(driver.claimedScoutsFrom[0].name, 'Iris Keller');
  });

  it('parses compact discrete TO and FROM comments without the word Taking', async () => {
    const { parseDriverComments } = await import('../src/twh/comment-bridge.js');

    const drivers = [
      {
        name: 'Simone, Jason',
        attending: 'Y',
        seats: 4,
        drivingToFrom: 'Both',
        comment: 'TO (1): Iris Keller. FROM (2): Julia Palmer. Departing Sunday morning.',
      },
    ];

    const scouts = [
      { name: 'Keller, Iris', patrol: 'Dragon' },
      { name: 'Palmer, Julia', patrol: 'Falcon' },
    ];

    const adults = [
      { name: 'Simone, Jason', leadership: 'Adult' },
    ];

    const result = parseDriverComments(drivers, scouts, adults);
    const driver = result.enrichedDrivers[0];
    assert.equal(driver.toSeats, 1);
    assert.equal(driver.fromSeats, 2);
    assert.equal(driver.cleanNote, 'Departing Sunday morning.');
    assert.equal(driver.claimedScoutsTo.length, 1);
    assert.equal(driver.claimedScoutsTo[0].name, 'Iris Keller');
    assert.equal(driver.claimedScoutsFrom.length, 1);
    assert.equal(driver.claimedScoutsFrom[0].name, 'Julia Palmer');
  });

  it('parses freeform leg prefix and extracts clean note for complex driver comments', async () => {
    const { parseDriverComments } = await import('../src/twh/comment-bridge.js');

    const drivers = [
      {
        name: 'Simone, Jason',
        attending: 'Y',
        seats: 3,
        drivingToFrom: 'Both',
        comment: 'TO: Myself and Riley only, One avaliable seat on return. Departing Sunday morning.',
      },
    ];

    const scouts = [
      { name: 'Simone, Riley', patrol: 'Sun Bear' },
    ];

    const adults = [
      { name: 'Simone, Jason', leadership: 'Adult' },
    ];

    const result = parseDriverComments(drivers, scouts, adults);
    const driver = result.enrichedDrivers[0];
    assert.equal(driver.claimedScoutsTo.length, 1);
    assert.equal(driver.claimedScoutsTo[0].name, 'Riley Simone');
  });

  it('matches and disambiguates First L. / First L surname initials and rejects same-initial ambiguity', async () => {
    const { parseDriverComments } = await import('../src/twh/comment-bridge.js');

    const withPeriod = parseDriverComments(
      [{ name: 'Keller, Sam', attending: 'Y', seats: 4, drivingToFrom: 'Both', comment: 'BOTH (4): Iris K., Julia P. Arriving Friday night.' }],
      [{ name: 'Keller, Iris', patrol: 'Dragon' }, { name: 'Palmer, Julia', patrol: 'Falcon' }],
      [{ name: 'Keller, Sam', leadership: 'Adult' }],
    );
    const d1 = withPeriod.enrichedDrivers[0];
    assert.equal(d1.toSeats, 4);
    assert.equal(d1.fromSeats, 4);
    assert.equal(d1.cleanNote, 'Arriving Friday night.');
    assert.equal(d1.claimedScoutsTo.length, 2);
    assert.ok(d1.claimedScoutsTo.some((s) => s.name === 'Iris Keller'));
    assert.ok(d1.claimedScoutsTo.some((s) => s.name === 'Julia Palmer'));

    const withoutPeriod = parseDriverComments(
      [{ name: 'Keller, Sam', attending: 'Y', seats: 4, drivingToFrom: 'Both', comment: 'BOTH (4): Iris K, Julia P. Arriving Friday night.' }],
      [{ name: 'Keller, Iris', patrol: 'Dragon' }, { name: 'Palmer, Julia', patrol: 'Falcon' }],
      [{ name: 'Keller, Sam', leadership: 'Adult' }],
    );
    const d2 = withoutPeriod.enrichedDrivers[0];
    assert.equal(d2.claimedScoutsTo.length, 2);
    assert.ok(d2.claimedScoutsTo.some((s) => s.name === 'Iris Keller'));
    assert.ok(d2.claimedScoutsTo.some((s) => s.name === 'Julia Palmer'));

    const disambiguated = parseDriverComments(
      [{ name: 'Leader, Dan', attending: 'Y', seats: 4, drivingToFrom: 'Both', comment: 'BOTH (4): Hannah P., Hannah R.' }],
      [{ name: 'Parker, Hannah', patrol: 'Dragon' }, { name: 'Reed, Hannah', patrol: 'Falcon' }],
      [{ name: 'Leader, Dan', leadership: 'Adult' }],
    );
    assert.equal(disambiguated.enrichedDrivers[0].claimedScoutsTo.length, 2);
    assert.ok(disambiguated.enrichedDrivers[0].claimedScoutsTo.some((s) => s.name === 'Hannah Parker'));
    assert.ok(disambiguated.enrichedDrivers[0].claimedScoutsTo.some((s) => s.name === 'Hannah Reed'));
    assert.equal(disambiguated.clarificationsNeeded.length, 0);

    const ambiguous = parseDriverComments(
      [{ name: 'Leader, Dan', attending: 'Y', seats: 4, drivingToFrom: 'Both', comment: 'BOTH (4): Hannah P.' }],
      [{ name: 'Parker, Hannah', patrol: 'Dragon' }, { name: 'Patterson, Hannah', patrol: 'Falcon' }],
      [{ name: 'Leader, Dan', leadership: 'Adult' }],
    );
    assert.equal(ambiguous.enrichedDrivers[0].claimedScoutsTo.length, 0);
    assert.equal(ambiguous.clarificationsNeeded.length, 1);
    assert.ok(ambiguous.clarificationsNeeded[0].token.includes('Hannah P'));
  });

  it('accurately detects functional equivalence between driver comments to prevent false conflicts', async () => {
    const { areCommentsFunctionallyEquivalent, normalizeCommentForComparison } = await import('../src/twh/comment-bridge.js');

    // Identical comments
    const c1 = 'TO (1): Riley S.. FROM (2): Riley S.. One available seat on return. Departing Sunday morning';
    const c2 = 'TO (1): Riley S.. FROM (2): Riley S.. One available seat on return. Departing Sunday morning';
    assert.ok(areCommentsFunctionallyEquivalent(c1, c2));

    // Double-dot vs single-dot and trailing period differences
    const c3 = 'TO (1): Riley S. FROM (2): Riley S. One available seat on return. Departing Sunday morning.';
    assert.ok(areCommentsFunctionallyEquivalent(c1, c3));

    // Surname initial with period vs without period (Iris K. vs Iris K)
    const cWithDot = 'BOTH (2): Iris K., Julia P. Arriving Friday night.';
    const cWithoutDot = 'BOTH (2): Iris K, Julia P. Arriving Friday night.';
    assert.ok(areCommentsFunctionallyEquivalent(cWithDot, cWithoutDot));

    // Case difference in leg prefixes (Both vs BOTH) and extra spaces
    const c4 = 'both (2): Iris K., Julia P.   Arriving Friday night.';
    const c5 = 'BOTH (2): Iris K., Julia P. Arriving Friday night';
    assert.ok(areCommentsFunctionallyEquivalent(c4, c5));

    // Genuine difference in seat counts
    const diffSeats = 'BOTH (3): Iris K., Julia P. Arriving Friday night';
    assert.ok(!areCommentsFunctionallyEquivalent(c4, diffSeats));

    // Genuine difference in riders
    const diffRiders = 'BOTH (2): Iris K., Anya L. Arriving Friday night';
    assert.ok(!areCommentsFunctionallyEquivalent(c4, diffRiders));

    // Genuine difference in driver note
    const diffNote = 'BOTH (2): Iris K., Julia P. Leaving Saturday morning';
    assert.ok(!areCommentsFunctionallyEquivalent(c4, diffNote));
  });

  it('prioritizes exact primary TWH names over nicknames even with nickname competition and prevents token re-use', async () => {
    const { parseDriverComments } = await import('../src/twh/comment-bridge.js');

    const result = parseDriverComments(
      [{ name: 'Parker, Hannah', attending: 'Y', seats: 3, drivingToFrom: 'Both', comment: 'Driving Tessa, Maddie Carter, and Chloe King' }],
      [
        { name: 'Parker, Tessa', patrol: 'Dragon' },
        { name: 'Carter, Maddie', patrol: 'Dragon' },
        { name: 'King, Chloe', patrol: 'Dragon' },
        { name: 'Walker, Madison', patrol: 'Falcon' },
        { name: 'Wong, Madison', patrol: 'Falcon' },
      ],
      [{ name: 'Parker, Hannah', leadership: 'Adult' }],
    );
    const driver = result.enrichedDrivers[0];
    assert.equal(driver.claimedScouts.length, 3);
    assert.ok(driver.claimedScouts.some((s) => s.name === 'Maddie Carter'));
    assert.ok(driver.claimedScouts.some((s) => s.name === 'Chloe King'));
    assert.ok(driver.claimedScouts.some((s) => s.name === 'Tessa Parker'));
    assert.ok(!driver.claimedScouts.some((s) => s.name.includes('Madison')));
    assert.equal(result.clarificationsNeeded.length, 0);

    // Primary name "Maddie" on Carter, Maddie MUST win over secondary nickname on Walker, Madison
    const direct = parseDriverComments(
      [{ name: 'Driver, Bob', attending: 'Y', seats: 3, drivingToFrom: 'Both', comment: 'Taking Maddie' }],
      [{ name: 'Carter, Maddie', patrol: 'Dragon' }, { name: 'Walker, Madison', patrol: 'Falcon' }],
      [{ name: 'Driver, Bob', leadership: 'Adult' }],
    );
    assert.equal(direct.enrichedDrivers[0].claimedScouts.length, 1);
    assert.equal(direct.enrichedDrivers[0].claimedScouts[0].name, 'Maddie Carter');
    assert.equal(direct.clarificationsNeeded.length, 0);
  });

  it('matches Maddy as a nickname alias for Maddie for attending and non-attending scouts', async () => {
    const { parseDriverComments } = await import('../src/twh/comment-bridge.js');

    const attendingResult = parseDriverComments(
      [{ name: 'Sawyer, Steve', attending: 'N', seats: 4, drivingToFrom: 'Both', comment: 'Taking Lucy, Maddy Sawyer plus my fam no spare seats' }],
      [{ name: 'Sawyer, Maddie', patrol: 'Dragon' }, { name: 'Alden, Lucy', patrol: 'Falcon' }],
      [{ name: 'Sawyer, Steve', leadership: 'Adult' }],
    );
    const attendingNames = attendingResult.enrichedDrivers[0].claimedScouts.map((s) => s.name);
    assert.equal(attendingNames.length, 2);
    assert.ok(attendingNames.includes('Lucy Alden'));
    assert.ok(attendingNames.includes('Maddy Sawyer') || attendingNames.includes('Maddie Sawyer'));
    assert.equal(attendingResult.clarificationsNeeded.length, 0);

    // Non-attending roster scouts via nickname (Madeline -> Maddy Sawyer)
    const rosterResult = parseDriverComments(
      [{ name: 'Sawyer, Steve', attending: 'Y', seats: 4, drivingToFrom: 'Both', comment: 'taking both his kids, Lucy and Madeline' }],
      [],
      [{ name: 'Sawyer, Steve', leadership: 'Adult' }],
      [
        { name: 'Sawyer, Steve', isAdult: true, patrol: '' },
        { name: 'Sawyer, Lucy', isAdult: false, patrol: 'Falcon' },
        { name: 'Sawyer, Maddy', isAdult: false, patrol: 'Dragon' },
      ],
    );
    const rosterDriver = rosterResult.enrichedDrivers[0];
    assert.equal(rosterDriver.claimedScouts.length, 2);
    const nonAttendingNames = rosterDriver.claimedScouts.map((s) => s.name);
    assert.ok(nonAttendingNames.includes('Lucy Sawyer'));
    assert.ok(nonAttendingNames.includes('Maddy Sawyer'));
    assert.ok(rosterDriver.claimedScouts.every((s) => s.notAttending === true));
    assert.equal(rosterDriver.cleanNote, '');
  });

  it('detects duplicate rider claims when multiple drivers claim the same scout on a trip leg (Penny Collins)', async () => {
    const { parseDriverComments } = await import('../src/twh/comment-bridge.js');

    const drivers = [
      {
        name: 'Driver, Alice',
        attending: 'Y',
        seats: 3,
        drivingToFrom: 'Both',
        comment: 'Taking Penny Collins',
      },
      {
        name: 'Driver, Bob',
        attending: 'Y',
        seats: 3,
        drivingToFrom: 'Both',
        comment: 'Taking Penny Collins',
      },
    ];

    const scouts = [
      { name: 'Collins, Penny', patrol: 'Dragon' },
    ];

    const adults = [
      { name: 'Driver, Alice', leadership: 'Adult' },
      { name: 'Driver, Bob', leadership: 'Adult' },
    ];

    const result = parseDriverComments(drivers, scouts, adults);

    // Duplicate should be consolidated per scout combining TO and FROM legs
    assert.ok(result.duplicateRiderClaims);
    assert.equal(result.duplicateRiderClaims.length, 1); // Consolidated across both legs
    const claim = result.duplicateRiderClaims[0];
    assert.equal(claim.scoutName, 'Collins, Penny');
    assert.equal(claim.direction, 'Both');
    assert.deepEqual(claim.drivers, ['Driver, Alice', 'Driver, Bob']);
    assert.deepEqual(claim.driversTo, ['Driver, Alice', 'Driver, Bob']);
    assert.deepEqual(claim.driversFrom, ['Driver, Alice', 'Driver, Bob']);

    // Scout status should indicate duplicate
    const penny = result.enrichedScouts.find((s) => s.name === 'Collins, Penny');
    assert.ok(penny);
    assert.equal(penny.rideStatus, 'duplicate');
    assert.equal(penny.isDuplicate, true);
  });

  it('strictly preserves the original comment order of riders instead of sorting alphabetically', async () => {
    const { parseDriverComments } = await import('../src/twh/comment-bridge.js');

    const drivers = [
      {
        name: 'Parker, Hannah',
        attending: 'Y',
        seats: 4,
        drivingToFrom: 'Both',
        comment: 'Driving Tessa, Maddie Carter, and Chloe King',
      },
      {
        name: 'Cooper, Paul',
        attending: 'Y',
        seats: 4,
        drivingToFrom: 'Both',
        comment: 'Taking Thomas (adult), and Owen',
      },
    ];

    const scouts = [
      { name: 'Carter, Maddie', patrol: 'Dragon' },
      { name: 'King, Chloe', patrol: 'Falcon' },
      { name: 'Parker, Tessa', patrol: 'Dragon' },
      { name: 'Alden, Owen', patrol: 'Falcon' },
    ];

    const adults = [
      { name: 'Parker, Hannah', leadership: 'Committee Chair' },
      { name: 'Cooper, Paul', leadership: 'Adult' },
      { name: 'Reed, Thomas', leadership: 'Adult' },
    ];

    const result = parseDriverComments(drivers, scouts, adults);
    const hannah = result.enrichedDrivers.find((d) => d.name === 'Parker, Hannah');

    // Tessa (index 8), Maddie Carter (index 15), Chloe King (index 34)
    // Must NOT be sorted alphabetically (Carter, King, Parker)
    assert.equal(hannah.claimedScouts.length, 3);
    assert.equal(hannah.claimedScouts[0].name, 'Tessa Parker');
    assert.equal(hannah.claimedScouts[1].name, 'Maddie Carter');
    assert.equal(hannah.claimedScouts[2].name, 'Chloe King');

    assert.equal(hannah.claimedRidersTo.length, 3);
    assert.equal(hannah.claimedRidersTo[0].name, 'Tessa Parker');
    assert.equal(hannah.claimedRidersTo[1].name, 'Maddie Carter');
    assert.equal(hannah.claimedRidersTo[2].name, 'Chloe King');

    // Paul Cooper: adult Thomas mentioned before scout Owen
    const paul = result.enrichedDrivers.find((d) => d.name === 'Cooper, Paul');
    assert.equal(paul.claimedRidersTo.length, 2);
    assert.equal(paul.claimedRidersTo[0].name, 'Thomas Reed');
    assert.equal(paul.claimedRidersTo[0].type, 'adult');
    assert.equal(paul.claimedRidersTo[1].name, 'Owen Alden');
    assert.equal(paul.claimedRidersTo[1].type, 'scout');
  });

  it('correctly matches compound surname with minor typo and discrete TO/FROM split without ambiguity (David Carter & Morgan Di Silvestro)', async () => {
    const { parseDriverComments } = await import('../src/twh/comment-bridge.js');

    const drivers = [
      {
        name: 'Carter, David',
        attending: 'Y',
        seats: 5,
        drivingToFrom: 'Both',
        comment: 'Returning sunday evening. TO: Sarah Carter, Morgan Di Silvestri, Wendy Dunn. FROM (Sunday): Open.',
      },
    ];

    const scouts = [
      { name: 'Carter, Sarah', patrol: 'Dragon' },
      { name: 'Di Silvestro, Morgan', patrol: 'Falcon' },
      { name: 'Miller, Morgan', patrol: 'Dragon' },
      { name: 'Dunn, Wendy', patrol: 'Falcon' },
    ];

    const adults = [
      { name: 'Carter, David', leadership: 'Adult' },
    ];

    const result = parseDriverComments(drivers, scouts, adults);
    const driver = result.enrichedDrivers[0];

    assert.equal(driver.cleanNote, 'Returning sunday evening');
    assert.equal(driver.claimedScoutsTo.length, 3);
    assert.equal(driver.claimedScoutsFrom.length, 0);

    const toNames = driver.claimedScoutsTo.map((s) => s.name);
    assert.ok(toNames.includes('Sarah Carter'));
    assert.ok(toNames.includes('Morgan Di Silvestro'));
    assert.ok(toNames.includes('Wendy Dunn'));

    // Zero ambiguity / clarifications needed
    assert.equal(result.clarificationsNeeded.length, 0);

    // Scout direction check
    const morgan = result.enrichedScouts.find((s) => s.name === 'Di Silvestro, Morgan');
    assert.equal(morgan.rideDirection, 'To');
    assert.equal(morgan.assignedDriverTo, 'Carter, David');
    assert.equal(morgan.assignedDriverFrom, null);
    assert.equal(morgan.assignedDriver, 'Carter, David');

    const sarah = result.enrichedScouts.find((s) => s.name === 'Carter, Sarah');
    assert.equal(sarah.rideDirection, 'To');
    assert.equal(sarah.assignedDriverTo, 'Carter, David');
    assert.equal(sarah.assignedDriverFrom, null);
  });

  it('correctly matches scout who shares first name with driver in full name comment (Olivia Norris & Olivia Ellis)', async () => {
    const { parseDriverComments } = await import('../src/twh/comment-bridge.js');

    const drivers = [
      {
        name: 'Norris, Olivia',
        attending: 'Y',
        seats: 2,
        drivingToFrom: 'Both',
        comment: 'Driving myself, Matilda Norris and Olivia Ellis (TBD on space for others)',
      },
    ];

    const scouts = [
      { name: 'Norris, Matilda', patrol: 'Dragon' },
      { name: 'Ellis, Olivia', patrol: 'Falcon' },
    ];

    const adults = [
      { name: 'Norris, Olivia', leadership: 'Adult' },
    ];

    const result = parseDriverComments(drivers, scouts, adults);
    const driver = result.enrichedDrivers[0];

    assert.equal(driver.claimedScouts.length, 2);
    const claimed = driver.claimedScouts.map((s) => s.name);
    assert.ok(claimed.includes('Matilda Norris'));
    assert.ok(claimed.includes('Olivia Ellis'));
    assert.equal(result.clarificationsNeeded.length, 0);

    const oliviaScout = result.enrichedScouts.find((s) => s.name === 'Ellis, Olivia');
    assert.equal(oliviaScout.assignedDriver, 'Norris, Olivia');
    assert.equal(oliviaScout.rideStatus, 'confirmed');

    const matildaScout = result.enrichedScouts.find((s) => s.name === 'Norris, Matilda');
    assert.equal(matildaScout.assignedDriver, 'Norris, Olivia');
  });

  it('handles Ken Fujimoto comment by matching confirmed scouts and flagging nickname surname as ambiguous (Ren Russell -> Adeline Russell)', async () => {
    const { parseDriverComments } = await import('../src/twh/comment-bridge.js');

    const drivers = [
      {
        name: 'Fujimoto, Ken',
        attending: 'Y',
        seats: 4,
        drivingToFrom: 'Both',
        comment: 'Driving myself, Hana, and Yuki Takahashi, Ren Russell',
      },
    ];

    const scouts = [
      { name: 'Fujimoto, Hana', patrol: 'Dragon' },
      { name: 'Takahashi, Yuki', patrol: 'Falcon' },
      { name: 'Russell, Adeline', patrol: 'Dragon' },
    ];

    const adults = [
      { name: 'Fujimoto, Ken', leadership: 'Adult' },
    ];

    const result = parseDriverComments(drivers, scouts, adults);
    const driver = result.enrichedDrivers[0];

    // Hana Fujimoto & Yuki Takahashi confirmed
    assert.equal(driver.claimedScouts.length, 2);
    const names = driver.claimedScouts.map((s) => s.name);
    assert.ok(names.includes('Hana Fujimoto'));
    assert.ok(names.includes('Yuki Takahashi'));

    // Ren Russell flagged as ambiguous
    assert.equal(driver.ambiguousNotes.length, 1);
    const amb = driver.ambiguousNotes[0];
    assert.equal(amb.token, 'Ren Russell');
    assert.ok(amb.candidates.includes('Adeline Russell'));

    // Original comment order preserved in claimedRidersTo
    assert.equal(driver.claimedRidersTo.length, 3);
    assert.equal(driver.claimedRidersTo[0].name, 'Hana Fujimoto');
    assert.equal(driver.claimedRidersTo[1].name, 'Yuki Takahashi');
    assert.equal(driver.claimedRidersTo[2].token, 'Ren Russell');
  });

  it('parses Stephen Rogers comment as unified with driver self-token and explicit 0 available', async () => {
    const { parseDriverComments } = await import('../src/twh/comment-bridge.js');

    const drivers = [
      {
        name: 'Rogers, Stephen',
        attending: 'Y',
        seats: 2,
        drivingToFrom: 'Both',
        comment: 'TO and FROM (2 seats, driver and Zoe, rest for family, 0 available)',
      },
    ];

    const scouts = [
      { name: 'Rogers, Zoe', patrol: 'Falcon' },
    ];

    const adults = [
      { name: 'Rogers, Stephen', leadership: 'Adult' },
    ];

    const result = parseDriverComments(drivers, scouts, adults);
    const driver = result.enrichedDrivers[0];

    // Zoe Rogers confirmed for both legs
    assert.equal(driver.claimedScouts.length, 1);
    assert.equal(driver.claimedScouts[0].name, 'Zoe Rogers');
    assert.equal(driver.claimedScoutsTo.length, 1);
    assert.equal(driver.claimedScoutsFrom.length, 1);

    // Capacity and open seats
    assert.equal(driver.toSeats, 1);
    assert.equal(driver.fromSeats, 1);
    assert.equal(driver.openSeats, 0);

    const zoe = result.enrichedScouts.find((s) => s.name === 'Rogers, Zoe');
    assert.equal(zoe.assignedDriver, 'Rogers, Stephen');
    assert.ok(['confirmed', 'unique_first', 'family_match'].includes(zoe.rideStatus));
  });

  it('parses Dana Baker comment with non-attending roster members (Chris & Nora Baker)', async () => {
    const { parseDriverComments } = await import('../src/twh/comment-bridge.js');

    const drivers = [
      {
        name: 'Baker, Dana',
        attending: 'Y',
        seats: 3,
        drivingToFrom: 'Both',
        comment: 'Dana, Chris & Nora',
      },
    ];

    // Neither Chris nor Nora is in the event attendees
    const scouts = [
      { name: 'Abbott, Claire', patrol: 'Falcon' },
    ];

    const adults = [
      { name: 'Baker, Dana', leadership: 'Scoutmaster' },
    ];

    const rosterMembers = [
      { name: 'Baker, Dana', isAdult: true, patrol: '' },
      { name: 'Baker, Chris', isAdult: true, patrol: '' },
      { name: 'Baker, Nora', isAdult: false, patrol: 'Falcon' },
    ];

    const result = parseDriverComments(drivers, scouts, adults, rosterMembers);
    const driver = result.enrichedDrivers[0];

    // Chris Baker matched as adult rider
    assert.equal(driver.claimedAdults.length, 1);
    assert.equal(driver.claimedAdults[0], 'Chris Baker');

    // Nora Baker matched as non-attending scout rider
    assert.equal(driver.claimedScouts.length, 1);
    assert.equal(driver.claimedScouts[0].name, 'Nora Baker');
    assert.equal(driver.claimedScouts[0].notAttending, true);

    // Enriched scouts should include Nora tagged as Not Attending
    const nora = result.enrichedScouts.find((s) => s.name === 'Baker, Nora');
    assert.ok(nora);
    assert.equal(nora.attending, 'N');
    assert.equal(nora.assignedDriver, 'Baker, Dana');
    assert.equal(nora.rideNote, 'Not Attending');
  });

  it('parses Todd Walker comment preserving Alice Harlan and flagging repeated Madison as ambiguous', async () => {
    const { parseDriverComments } = await import('../src/twh/comment-bridge.js');

    const drivers = [
      {
        name: 'Walker, Todd',
        attending: 'Y',
        seats: 5,
        drivingToFrom: 'Both',
        comment: 'BOTH (4): Madison W.. Madison, Alice Harlan',
      },
    ];

    const scouts = [
      { name: 'Walker, Madison', patrol: 'Dragon' },
      { name: 'Harlan, Alice', patrol: 'Falcon' },
      { name: 'Carter, Maddie', patrol: 'Gator' },
    ];

    const adults = [
      { name: 'Walker, Todd', leadership: 'Adult' },
    ];

    const result = parseDriverComments(drivers, scouts, adults);
    const driver = result.enrichedDrivers[0];

    assert.equal(driver.toSeats, 4);
    assert.equal(driver.fromSeats, 4);

    // Both Madison Walker and Alice Harlan confirmed
    assert.equal(driver.claimedScoutsTo.length, 2);
    const toNames = driver.claimedScoutsTo.map((s) => s.name);
    assert.ok(toNames.includes('Madison Walker'));
    assert.ok(toNames.includes('Alice Harlan'));

    // Repeated Madison flagged as ambiguous
    assert.equal(driver.ambiguousNotes.length, 1);
    assert.equal(driver.ambiguousNotes[0].token, 'Madison');
    assert.ok(driver.ambiguousNotes[0].candidates.includes('Madison Walker'));

    // Order in claimedRidersTo strictly preserved
    assert.equal(driver.claimedRidersTo.length, 3);
    assert.equal(driver.claimedRidersTo[0].name, 'Madison Walker');
    assert.equal(driver.claimedRidersTo[1].token, 'Madison');
    assert.equal(driver.claimedRidersTo[2].name, 'Alice Harlan');

    const alice = result.enrichedScouts.find((s) => s.name === 'Harlan, Alice');
    assert.equal(alice.assignedDriver, 'Walker, Todd');
    assert.equal(alice.rideStatus, 'confirmed');
  });

  it('buildNameDictionary generates deterministic First L compact names without periods and handles compound surnames and disambiguation', async () => {
    const { buildNameDictionary } = await import('../src/twh/comment-bridge.js');

    const members = [
      { name: 'Hayes, Aubrey P' },
      { name: 'Di Silvestro, Morgan' },
      { name: 'Carter, Sarah' },
      { name: 'Chen, Sarah' },
      { name: 'Palmer, Julia' },
      { name: 'Reed, Thomas', isAdult: true },
    ];

    const dict = buildNameDictionary(members);

    // Aubrey P Hayes -> Aubrey H (no period, middle initial ignored)
    const aubrey = dict.get('Hayes, Aubrey P');
    assert.ok(aubrey);
    assert.equal(aubrey.compactName, 'Aubrey H');
    assert.equal(aubrey.displayName, 'Aubrey Hayes');

    // Morgan Di Silvestro -> Morgan D (single initial D, compound surname)
    const morgan = dict.get('Di Silvestro, Morgan');
    assert.ok(morgan);
    assert.equal(morgan.compactName, 'Morgan D');
    assert.equal(morgan.displayName, 'Morgan Di Silvestro');

    // Julia Palmer -> Julia P (unique)
    const julia = dict.get('Palmer, Julia');
    assert.ok(julia);
    assert.equal(julia.compactName, 'Julia P');

    // Sarah Carter and Sarah Chen -> collision on "Sarah C" -> disambiguate to full names
    const sarahCarter = dict.get('Carter, Sarah');
    const sarahChen = dict.get('Chen, Sarah');
    assert.ok(sarahCarter);
    assert.ok(sarahChen);
    assert.equal(sarahCarter.compactName, 'Sarah Carter');
    assert.equal(sarahChen.compactName, 'Sarah Chen');

    // Thomas Reed has 'Tom' in tokens
    const tom = dict.get('Reed, Thomas');
    assert.ok(tom);
    assert.ok(tom.tokens.includes('Tom'));
  });

  it('prevents driver surname from becoming cleanNote when driver enters full name with typo or relative (Christina Price & Jason Simone)', async () => {
    const { parseDriverComments } = await import('../src/twh/comment-bridge.js');

    const drivers = [
      {
        name: 'Price, Christina',
        attending: 'Y',
        seats: 4,
        drivingToFrom: 'Both',
        comment: 'Christana price , Megan price',
      },
      {
        name: 'Simone, Jason',
        attending: 'Y',
        seats: 4,
        drivingToFrom: 'Both',
        comment: 'Riley Simone',
      },
    ];

    const scouts = [
      { name: 'Price, Megan', patrol: 'Falcon' },
      { name: 'Simone, Riley', patrol: 'Dragon' },
    ];

    const adults = [
      { name: 'Price, Christina', leadership: 'Adult' },
      { name: 'Simone, Jason', leadership: 'Adult' },
    ];

    const result = parseDriverComments(drivers, scouts, adults);
    const priceDriver = result.enrichedDrivers.find((d) => d.name === 'Price, Christina');
    const simoneDriver = result.enrichedDrivers.find((d) => d.name === 'Simone, Jason');

    // Megan Price claimed, cleanNote should NOT contain "price"
    assert.equal(priceDriver.claimedScouts.length, 1);
    assert.equal(priceDriver.claimedScouts[0].name, 'Megan Price');
    assert.equal(priceDriver.cleanNote, '');

    // Riley Simone claimed, cleanNote should NOT contain "simone"
    assert.equal(simoneDriver.claimedScouts.length, 1);
    assert.equal(simoneDriver.claimedScouts[0].name, 'Riley Simone');
    assert.equal(simoneDriver.cleanNote, '');
  });
});

