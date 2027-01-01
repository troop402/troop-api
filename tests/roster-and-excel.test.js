import './helpers/isolate-env.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, before, describe, it } from 'node:test';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

describe('Carpool Excel export unit test', () => {
  it('generates an Excel workbook with proper sections, headers, and pre-filled slots', async () => {
    const { buildCarpoolWorkbook } = await import('../excel-export.js');

    const mockData = {
      meta: {
        title: 'Mt. Lassen Campout',
        start: '10/10/2026 5:00 PM',
        end: '10/12/2026 11:00 AM',
        location: 'Mt. Lassen State Park',
      },
      stats: {
        totalDrivers: 2,
        totalSeatsOffered: 7,
        totalAttendingScouts: 5,
        assignedScoutsCount: 3,
        unassignedScoutsCount: 2,
        seatBalance: 2,
        adultRidersCount: 0,
      },
      drivers: [
        {
          name: 'Keller, Sam',
          phone: '925-555-0191',
          seats: 4,
          comment: 'driving Iris, Julia',
          claimedScouts: [{ name: 'Iris Keller' }, { name: 'Julia Palmer' }],
          drivingToFrom: 'Both',
          attending: 'Y',
        },
        {
          name: 'Bennett, Darren',
          phone: '925-555-0192',
          seats: 1,
          comment: 'leave Saturday night',
          claimedScouts: [{ name: 'Kyla Bennett' }],
          drivingToFrom: 'From',
          attending: 'Y',
        },
      ],
      scouts: [
        { name: 'Iris Keller', patrol: 'Dragon', assignedDriver: 'Keller, Sam', rideStatus: 'confirmed' },
        { name: 'Julia Palmer', patrol: 'Dragon', assignedDriver: 'Keller, Sam', rideStatus: 'confirmed' },
        { name: 'Kyla Bennett', patrol: 'Falcon', assignedDriver: 'Bennett, Darren', rideStatus: 'confirmed' },
        { name: 'Charlie Brown', patrol: 'Gator', assignedDriver: null, rideStatus: 'unassigned' },
        { name: 'Lucy van Pelt', patrol: 'Gator', assignedDriver: null, rideStatus: 'unassigned' },
      ],
    };

    const workbook = await buildCarpoolWorkbook(mockData);
    assert.ok(workbook);

    // Verify all 4 sheets are present
    const carpoolSheet = workbook.getWorksheet('Carpool');
    const summarySheet = workbook.getWorksheet('Summary');
    const scoutSheet = workbook.getWorksheet('Scout roster');
    const adultSheet = workbook.getWorksheet('Adult roster');

    assert.ok(carpoolSheet, 'Carpool sheet should exist');
    assert.ok(summarySheet, 'Summary sheet should exist');
    assert.ok(scoutSheet, 'Scout roster sheet should exist');
    assert.ok(adultSheet, 'Adult roster sheet should exist');

    // Verify title and metadata
    assert.equal(carpoolSheet.getCell('A1').value, 'T402G carpool sheet');
    assert.equal(carpoolSheet.getCell('B2').value, 'Mt. Lassen Campout');

    // Verify Sam Keller available passenger seats = 3 (4 total minus 1 driver)
    assert.equal(carpoolSheet.getCell('C27').value, 3);
    assert.equal(carpoolSheet.getCell('A27').value, 'Keller, Sam');

    // Verify Data Validation dropdown on scout seat cell E27
    assert.equal(carpoolSheet.getCell('E27').dataValidation?.type, 'list');
    assert.ok(carpoolSheet.getCell('E27').dataValidation?.formulae[0].includes("'Scout roster'"));

    // Verify real math KPI formulas
    assert.equal(carpoolSheet.getCell('E6').value.formula, 'COUNTA(E27:M27)');
    assert.equal(carpoolSheet.getCell('E7').value.formula, 'E2-E6');
    assert.equal(carpoolSheet.getCell('E8').value.formula, 'SUM(C27:C27)-E2');

    // Verify boolean availability formula in column N (seat 1)
    assert.equal(carpoolSheet.getCell('N27').value.formula, 'IF($C27<N$25, FALSE, TRUE)');
    assert.equal(carpoolSheet.getCell('N27').value.result, true);

    // Verify Summary sheet has formulas referencing rosters and Carpool
    assert.ok(summarySheet.getCell('A2').value.formula.includes("'Scout roster'!A2"));
    assert.ok(summarySheet.getCell('B2').value.formula.includes("COUNTIF(Carpool!"));

    // Verify buffer generation
    const buffer = await workbook.xlsx.writeBuffer();
    assert.ok(buffer.length > 5000);
  });

  it('generates workbook with custom state and live coordinator edits', async () => {
    const { buildCarpoolWorkbook } = await import('../excel-export.js');

    const mockData = {
      meta: { title: 'Campout Test' },
      stats: {},
      drivers: [],
      scouts: [],
    };

    const customState = {
      toDrivers: [
        {
          name: 'Leader, Jane',
          phone: '925-555-1234',
          seats: 4,
          comment: 'leaving at 7am',
          riders: ['Scout, One', 'Scout, Two'],
        },
      ],
      fromDrivers: [],
      unassignedScouts: [{ name: 'Scout, Three', patrol: 'Dragon' }],
    };

    const workbook = await buildCarpoolWorkbook(mockData, null, customState);
    assert.ok(workbook);

    const sheet = workbook.getWorksheet('Carpool');
    assert.equal(sheet.getCell('A27').value, 'Leader, Jane');
    assert.equal(sheet.getCell('C27').value, 4);
    assert.equal(sheet.getCell('E27').value, 'Scout, One');
    assert.equal(sheet.getCell('F27').value, 'Scout, Two');
    // Open seat ready for coordinator
    assert.equal(sheet.getCell('G27').value, null);
  });
});

describe('Scout and roster enrichment unit test', () => {
  it('extracts swim test, BSA registration, and medical dates in computeRosterSummary', async () => {
    const { computeRosterSummary } = await import('../server.js');

    const csvContent = [
      'Adult,Name,Patrol,Cell Phone,Swim Level,Swim Date,BSA ID,BSA Registration Ends,Medical Part A,Medical Part B,Medical Part C',
      'N,"Abbott, Claire",Gator,925-555-0101,Swimmer,8/23/2026,900000101,8/31/2027,8/17/2026,8/17/2026,4/17/2026',
      'Y,"Alden, Beth",,925-555-0102,,,900000102,3/31/2027,,,',
    ].join('\n');

    const summary = computeRosterSummary(Buffer.from(csvContent, 'utf8'));
    assert.equal(summary.totalMembers, 2);
    assert.equal(summary.scoutsCount, 1);
    assert.equal(summary.adultsCount, 1);

    const scout = summary.membersByName.get('abbott, claire');
    assert.ok(scout);
    assert.equal(scout.swimLevel, 'Swimmer');
    assert.equal(scout.swimDate, '8/23/2026');
    assert.equal(scout.bsaId, '900000101');
    assert.equal(scout.bsaRegistrationEnds, '8/31/2027');
    assert.equal(scout.medicalPartA, '8/17/2026');
    assert.equal(scout.medicalPartC, '4/17/2026');
  });

  it('preserves scout attendance comments and enriched fields through parseDriverComments', async () => {
    const { parseDriverComments } = await import('../server.js');

    const drivers = [
      {
        name: 'Alden, Beth',
        attending: 'Y',
        seats: 4,
        comment: 'driving Chloe',
      },
    ];

    const scouts = [
      {
        name: 'Alden, Chloe',
        patrol: 'Sun Bear',
        comment: 'Leaving early at noon',
        permissionGiven: 'Yes',
        medicalNeeded: 'A B',
        bsaRegistered: 'Current',
        bsaId: '900000102',
        swimTest: 'Swimmer',
        swimDate: '6/26/2026',
      },
    ];

    const adults = [{ name: 'Alden, Beth', leadership: 'Adult' }];

    const result = parseDriverComments(drivers, scouts, adults);
    const enriched = result.enrichedScouts.find((s) => s.name === 'Alden, Chloe');
    assert.ok(enriched);
    assert.equal(enriched.comment, 'Leaving early at noon');
    assert.equal(enriched.medicalNeeded, 'A B');
    assert.equal(enriched.bsaRegistered, 'Current');
    assert.equal(enriched.swimTest, 'Swimmer');
    assert.equal(enriched.swimDate, '6/26/2026');
    assert.equal(enriched.assignedDriver, 'Alden, Beth');
  });

  it('extracts detailed contact, address, and name fields in computeRosterSummary for family linking', async () => {
    const { computeRosterSummary } = await import('../server.js');

    const csvContent = [
      'Adult,Name,FIrst Name,Last Name,Spouse,Address,Mailing Address Line 1,City,Cell Phone,Home Phone,Email,Email #2',
      'Y,"Lin, Grace",Grace,Lin,,"123 Oak Lane Anytown, CA",123 Oak Lane,Anytown,,(925) 555-0111,glin@example.com,',
      'N,"Roy, Kira",Kira,Roy,,,"123 Oak Lane",Anytown,(925) 555-0111,,kroy@example.com,',
      'Y,"Cooper, Paul",Paul,Cooper,,,,,"(925) 555 0112",,pcooper@example.com,',
      'N,"Cooper, Nina",Nina,Cooper,,,,,"(925) 555 0112",,pcooper@example.com,',
    ].join('\n');

    const summary = computeRosterSummary(Buffer.from(csvContent, 'utf8'));
    assert.equal(summary.totalMembers, 4);
    assert.equal(summary.adultsCount, 2);
    assert.equal(summary.scoutsCount, 2);

    const grace = summary.membersByName.get('lin, grace');
    assert.ok(grace);
    assert.equal(grace.lastName, 'Lin');
    assert.equal(grace.homePhone, '(925) 555-0111');
    assert.equal(grace.city, 'Anytown');

    const kira = summary.membersByName.get('roy, kira');
    assert.ok(kira);
    assert.equal(kira.lastName, 'Roy');
    assert.equal(kira.mailingAddress, '123 Oak Lane');

    const paul = summary.membersByName.get('cooper, paul');
    assert.ok(paul);
    assert.equal(paul.cellPhone, '(925) 555-0112');
    assert.equal(paul.email, 'pcooper@example.com');
  });

  it('correctly maps bidirectional relationships using official TroopWebHost cross-reference reports', async () => {
    const { computeRosterSummary } = await import('../server.js');

    const rosterCsv = [
      'Adult,Name,FIrst Name,Last Name,Cell Phone,Home Phone,Email,Patrol,Rank,Age,Grade',
      'Y,"Lin, Grace",Grace,Lin,,(925) 555-0111,glin@example.com,,,',
      'N,"Roy, Kira",Kira,Roy,,,,Owl,Life,15,10',
      'Y,"Cooper, Paul",Paul,Cooper,(925) 555-0112,,pcooper@example.com,,,',
      'N,"Cooper, Nina",Nina,Cooper,,,,Owlet,Scout,12,7',
      'N,"Grant, Farah",Farah,Grant,,,,Falcon,Star,13,8',
      'Y,"Young, Nadia",Nadia,Young,(925) 555-0113,,nyoung@example.com,,,',
      'Y,"Sutton, Cindy",Cynthia,Sutton,,(925) 555-0114,csutton@example.com,,,',
      'N,"Sloan, Tessa",Tessa,Sloan,,,,Athena,Life,15,10',
    ].join('\n');

    // 52053: Scout Parent Cross Reference With Contact Info
    const crossRef52053 = [
      'Scout,Parent/Guardian,Relationship,"Parent\'s Phone","Parent\'s E-Mail"',
      '"Roy, Kira","Lin, Grace",Parent,"H: (925) 555-0111",glin@example.com',
      '"Cooper, Nina","Cooper, Paul",Parent,"C: (925) 555-0112",pcooper@example.com',
      '"Grant, Farah","Young, Nadia",Parent,"(925) 555-0113",nyoung@example.com',
      '"Sloan, Tessa","Sutton, Cynthia ""Cindy""",Parent,"H: (925) 555-0114",csutton@example.com',
    ].join('\n');

    // 52055: Parent Scout Cross Reference
    const crossRef52055 = [
      'Parent/Guardian,Scout,Relationship',
      '"Lin, Grace","Roy, Kira",Parent',
      '"Cooper, Paul","Cooper, Nina",Parent',
      '"Young, Nadia","Grant, Farah",Parent',
      '"Sutton, Cynthia ""Cindy""","Sloan, Tessa",Parent',
    ].join('\n');

    const summary = computeRosterSummary(
      Buffer.from(rosterCsv, 'utf8'),
      Buffer.from(crossRef52053, 'utf8'),
      Buffer.from(crossRef52055, 'utf8'),
    );

    assert.ok(summary.crossRef);
    const { scoutToParents, adultToScouts } = summary.crossRef;

    // Check Grace Lin -> Kira Roy
    const graceScouts = adultToScouts.get('grace lin');
    assert.ok(graceScouts);
    assert.equal(graceScouts.length, 1);
    assert.equal(graceScouts[0].name, 'Roy, Kira');
    assert.equal(graceScouts[0].patrol, 'Owl');
    assert.equal(graceScouts[0].rank, 'Life');
    assert.equal(graceScouts[0].age, '15');
    assert.equal(graceScouts[0].grade, '10');

    // Check Kira Roy -> Grace Lin
    const kiraParents = scoutToParents.get('kira roy');
    assert.ok(kiraParents);
    assert.equal(kiraParents.length, 1);
    assert.equal(kiraParents[0].name, 'Lin, Grace');
    assert.equal(kiraParents[0].email, 'glin@example.com');
    assert.equal(kiraParents[0].phone, '(925) 555-0111');
    assert.equal(kiraParents[0].relationship, 'Parent', 'Raw TWH entered relationship must be retained in the data model');
    assert.equal(graceScouts[0].relationship, 'Parent', 'Raw TWH entered relationship must be retained on adultToScouts');

    // Blank relationship in CSV falls back to 'Related'
    const { computeCrossReferenceMaps } = await import('../src/twh/roster.js');
    const blankRelMap = computeCrossReferenceMaps(
      Buffer.from('Scout,Parent/Guardian,Relationship,"Parent\'s Phone","Parent\'s E-Mail"\n"Doe, Sam","Doe, Pat",,"C: (925) 555-0199",pdoe@example.com\n', 'utf8'),
      null,
      new Map(),
    );
    assert.equal(blankRelMap.scoutToParents.get('sam doe')[0].relationship, 'Related', 'Blank CSV relationship must fall back to "Related"');

    // Compact parenthesized labels render "(Related)" while detail subheadings keep entered relationship
    const fsMod = await import('node:fs');
    const pathMod = await import('node:path');
    const rosterHtmlSrc = fsMod.readFileSync(pathMod.join(__dirname, '..', 'public', 'roster.html'), 'utf8');
    assert.ok(rosterHtmlSrc.includes('<span class="troop-pop-rel">(Related)</span>'), 'roster.html compact labels must render (Related)');
    assert.ok(rosterHtmlSrc.includes('<span>${esc(p.relationship || \'Related\')}</span>${ecBadge}'), 'roster.html detail subheading must show raw TWH relationship with optional EC badge');
    const drawerSrc = fsMod.readFileSync(pathMod.join(__dirname, '..', 'public', 'shared', 'all-cars-drawer.js'), 'utf8');
    assert.ok(drawerSrc.includes('<span class="troop-pop-rel">(Related)</span>'), 'all-cars-drawer.js compact labels must render (Related)');

    // Check Paul Cooper -> Nina Cooper
    const paulScouts = adultToScouts.get('paul cooper');
    assert.ok(paulScouts);
    assert.equal(paulScouts.length, 1);
    assert.equal(paulScouts[0].name, 'Cooper, Nina');
    assert.equal(paulScouts[0].patrol, 'Owlet');

    // Check Farah Grant -> Nadia Young
    const farahParents = scoutToParents.get('farah grant');
    assert.ok(farahParents);
    assert.equal(farahParents.length, 1);
    assert.equal(farahParents[0].name, 'Young, Nadia');
    assert.equal(farahParents[0].phone, '(925) 555-0113');

    // Check Cindy Sutton -> Tessa Sloan with nickname and quotes
    const cindyScouts = adultToScouts.get('cindy sutton');
    assert.ok(cindyScouts, 'Cindy Sutton should resolve Tessa Sloan');
    assert.equal(cindyScouts.length, 1);
    assert.equal(cindyScouts[0].name, 'Sloan, Tessa');
    assert.equal(cindyScouts[0].displayName, 'Tessa Sloan');

    // Check Tessa Sloan -> Cindy Sutton
    const tessaParents = scoutToParents.get('tessa sloan');
    assert.ok(tessaParents, 'Tessa Sloan should resolve Cindy Sutton');
    assert.equal(tessaParents.length, 1);
    assert.equal(tessaParents[0].phone, '(925) 555-0114');
  });

  it('optimistically links Emergency Contacts to related adults without false shared-landline merges', async () => {
    const { mergeEmergencyContactsWithRelated } = await import('../src/domain/identity.js');

    // 1. Exact name match flags isEmergencyContact and preserves extra emergency phone
    const r1 = mergeEmergencyContactsWithRelated({
      relatedAdults: [
        { name: 'Lin, Grace', displayName: 'Grace Lin', cellPhone: '(925) 555-0111', homePhone: '(925) 555-0100' },
        { name: 'Lin, David', displayName: 'David Lin', cellPhone: '(925) 555-0122', homePhone: '(925) 555-0100' },
      ],
      emergencyContact1: 'Grace Lin',
      emergencyContact1Phone: '(925) 555-0199',
      emergencyContact2: 'Grandma Rosa',
      emergencyContact2Phone: '(510) 555-0200',
    });
    assert.equal(r1.relatedAdults[0].isEmergencyContact, true);
    assert.equal(r1.relatedAdults[0].emergencyPhone, '(925) 555-0199');
    assert.equal(r1.relatedAdults[1].isEmergencyContact, false);
    assert.equal(r1.emergencyContacts.length, 1);
    assert.equal(r1.emergencyContacts[0].displayName, 'Grandma Rosa');

    // 2. Unique cell phone match links nickname variant to related adult
    const r2 = mergeEmergencyContactsWithRelated({
      relatedAdults: [
        { name: 'Sutton, Cynthia', displayName: 'Cynthia Sutton', cellPhone: '(925) 555-0114' },
      ],
      emergencyContact1: 'Cindy Sutton',
      emergencyContact1Phone: '(925) 555-0114',
    });
    assert.equal(r2.relatedAdults[0].isEmergencyContact, true);
    assert.equal(r2.emergencyContacts.length, 0);

    // 3. Shared home landline across 2 adults does NOT falsely merge an unrelated EC name
    const r3 = mergeEmergencyContactsWithRelated({
      relatedAdults: [
        { name: 'Alpha, Alex', displayName: 'Alex Alpha', homePhone: '(925) 555-0500', cellPhone: '(925) 555-0501' },
        { name: 'Alpha, Sam', displayName: 'Sam Alpha', homePhone: '(925) 555-0500', cellPhone: '(925) 555-0502' },
      ],
      emergencyContact1: 'Neighbor Pat',
      emergencyContact1Phone: '(925) 555-0500',
    });
    assert.equal(r3.relatedAdults[0].isEmergencyContact, false);
    assert.equal(r3.relatedAdults[1].isEmergencyContact, false);
    assert.equal(r3.emergencyContacts.length, 1);
    assert.equal(r3.emergencyContacts[0].displayName, 'Neighbor Pat');

    // 4. Shared home landline WITH matching first name disambiguates to the right adult
    const r4 = mergeEmergencyContactsWithRelated({
      relatedAdults: [
        { name: 'Alpha, Alex', displayName: 'Alex Alpha', homePhone: '(925) 555-0500', cellPhone: '(925) 555-0501' },
        { name: 'Alpha, Sam', displayName: 'Sam Alpha', homePhone: '(925) 555-0500', cellPhone: '(925) 555-0502' },
      ],
      emergencyContact1: 'Sam A.',
      emergencyContact1Phone: '(925) 555-0500',
    });
    assert.equal(r4.relatedAdults[0].isEmergencyContact, false);
    assert.equal(r4.relatedAdults[1].isEmergencyContact, true);
    assert.equal(r4.emergencyContacts.length, 0);
  });

  it('excludes Left Unit rows, keeps role-aware parent/scout links and security mappings, dedupes Email #2, and avoids duplicate Excel roster rows', async () => {
    const fs = await import('node:fs');
    const path = await import('node:path');
    const { computeRosterSummary, resolveRosterMemberByIdentity } = await import('../server.js');
    const { buildCarpoolWorkbook } = await import('../excel-export.js');

    const rosterCsv = [
      'Adult,Name,FIrst Name,Preferred Name,Last Name,Left Unit,Patrol,BSA ID,Cell Phone,Home Phone,Email,Email #2',
      'Y,"Shafer, Cindy",Cindy,,Shafer,5/01/2023,,,(510) 555-0100,,old@example.com,',
      'Y,"Shafer, Cindy",Cynthia,Cindy,Shafer,,Great Horned Owl,14297843,(510) 555-0199,,cmshafer@example.com,cmshafer@example.com',
      'N,"Wolinski, Claire",Claire,,Wolinski,10/01/2025,Owlet Patrol (F),140000001,,,former@example.com,',
      'Y,"Diaz, Isabel",Isabel,,Diaz,,,141907868,(619) 555-0101,,family@example.com,FAMILY@example.com',
      'N,"Diaz, Izzy",Isabel,Izzy,Diaz,,Tiki (F),141907869,(619) 555-0102,,izzy@example.com,',
      'Y,"Schonfeld, Stuart",Stuart,,Schonfeld,,,14197091,,(310) 555-0103,schstu@example.com,schstu@example.com',
      'N,"Skillern, Anna W",Anna,,Skillern,,Athena Patrol (F),141999999,(925) 555-0104,,anna@example.com,alt@example.com',
    ].join('\n');

    const crossRef52053 = [
      'Scout,Parent/Guardian,Relationship,"Parent\'s Phone","Parent\'s E-Mail"',
      '"Diaz, Isabel ""Izzy""","Diaz, Isabel",Parent,"C: (619) 555-0101",family@example.com',
    ].join('\n');

    const crossRef52055 = [
      'Parent/Guardian,Scout,Relationship',
      '"Diaz, Isabel","Diaz, Isabel ""Izzy""",Parent',
    ].join('\n');

    const userPerm45973 = [
      'User Name,User ID,Role,Role Description',
      '"Diaz, Isabel ""Izzy""",IDiaz,Scout,A Boy Scout',
      '"Diaz, Isabel",IDiaz776,Adult,A parent or adult leader',
      '"Skillern, Anna W",awei,Scout,A Boy Scout',
      '"Skillern, Anna W",awei,Scout Leader,Leader of scouts in their patrols',
      '"Skillern, Anna W",awei,Site Administrator,Admin',
    ].join('\n');

    const taskRole46073 = [
      'Authorized Task,Task Description,Role,Role Description',
      'Maintain Events,Edit events,Site Administrator,Admin',
    ].join('\n');

    const summary = computeRosterSummary(
      Buffer.from(rosterCsv, 'utf8'),
      Buffer.from(crossRef52053, 'utf8'),
      Buffer.from(crossRef52055, 'utf8'),
      Buffer.from(userPerm45973, 'utf8'),
      Buffer.from(taskRole46073, 'utf8'),
    );

    // 1. Left Unit rows excluded and explicit members array matches counts
    assert.equal(summary.totalMembers, 5);
    assert.equal(summary.adultsCount, 3);
    assert.equal(summary.scoutsCount, 2);
    assert.equal(summary.members.length, 5);
    assert.equal(summary.members.some((m) => m.name === 'Wolinski, Claire'), false);
    const activeCindy = summary.members.find((m) => m.name === 'Shafer, Cindy');
    assert.ok(activeCindy);
    assert.equal(activeCindy.bsaId, '14297843');
    assert.equal(activeCindy.email2, '');
    assert.equal(summary.membersByName.get('cindy shafer'), activeCindy);

    // 2. Role-aware Diaz mother/daughter collision (no self-scouts, no crossed logins)
    const isabelMom = summary.members.find((m) => m.name === 'Diaz, Isabel');
    const izzyScout = summary.members.find((m) => m.name === 'Diaz, Izzy');
    assert.ok(isabelMom && izzyScout);
    assert.equal(isabelMom.isAdult, true);
    assert.equal(izzyScout.isAdult, false);
    assert.equal(isabelMom.userId, 'IDiaz776');
    assert.equal(izzyScout.userId, 'IDiaz');
    assert.equal(summary.security.usersByUserId.get('idiaz')?.name, 'Diaz, Izzy');
    assert.equal(summary.security.usersByUserId.get('idiaz')?.isAdult, false);
    assert.equal(summary.security.usersByUserId.get('idiaz776')?.name, 'Diaz, Isabel');
    assert.equal(summary.security.usersByUserId.get('idiaz776')?.isAdult, true);

    const momScouts = summary.crossRef.adultToScouts.get('isabel diaz');
    assert.ok(momScouts && momScouts.length === 1);
    assert.equal(momScouts[0].name, 'Diaz, Izzy');
    assert.equal(momScouts[0].patrol, 'Tiki (F)');
    const izzyParents = summary.crossRef.scoutToParents.get('izzy diaz');
    assert.ok(izzyParents && izzyParents.length === 1);
    assert.equal(izzyParents[0].name, 'Diaz, Isabel');
    assert.equal(izzyParents[0].email2, '');

    // Role-aware identity lookup separates mother and daughter cleanly
    assert.equal(resolveRosterMemberByIdentity(summary, 'Diaz, Isabel "Izzy"', { isAdult: false }), izzyScout);
    assert.equal(resolveRosterMemberByIdentity(summary, 'Diaz, Isabel', { isAdult: true }), isabelMom);

    // 3. Scout holding Site Administrator remains isAdult: false
    const anna = summary.members.find((m) => m.name === 'Skillern, Anna W');
    assert.ok(anna);
    assert.equal(anna.isAdult, false);
    assert.equal(anna.userId, 'awei');
    assert.equal(summary.security.usersByUserId.get('awei')?.isAdult, false);
    assert.equal(anna.email2, 'alt@example.com'); // distinct email2 preserved

    // 4. Case-insensitive Email #2 deduplication
    const stuart = summary.members.find((m) => m.name === 'Schonfeld, Stuart');
    assert.equal(stuart.email, 'schstu@example.com');
    assert.equal(stuart.email2, '');
    assert.equal(isabelMom.email2, '');

    // 5. buildCarpoolWorkbook emits unique rows (header + unique members only)
    const wb = await buildCarpoolWorkbook({
      eventId: '9999',
      title: 'Dedupe Test Trip',
      date: '2026-12-31',
      drivers: [],
      scouts: [],
      adults: [],
    }, summary);
    const scoutSheet = wb.getWorksheet('Scout roster');
    const adultSheet = wb.getWorksheet('Adult roster');
    assert.equal(scoutSheet.rowCount, 1 + summary.scoutsCount);
    assert.equal(adultSheet.rowCount, 1 + summary.adultsCount);
  });

  it('safely deduplicates contact info and emergency contacts without erroneous merges', async () => {
    const { cleanAndDedupePhones, areExactSamePersonName } = await import('../server.js');

    // Consolidates identical Home and Cell numbers
    assert.equal(cleanAndDedupePhones('H: (925) 555-0121 C: (925) 555-0121'), '(925) 555-0121');
    assert.equal(cleanAndDedupePhones('H: 9255550122 C: (925) 555 0122'), '(925) 555-0122');

    // Preserves distinct numbers
    assert.equal(
      cleanAndDedupePhones('H: 9255550123 C: (925) 555-0124 W: 9255550124'),
      '(925) 555-0123 / (925) 555-0124'
    );
    assert.equal(
      cleanAndDedupePhones('(925) 555-0125', '925-555-0126'),
      '(925) 555-0125 / (925) 555-0126'
    );

    // Exact same person names in different order match
    assert.ok(areExactSamePersonName('Allen, Hannah', 'Hannah Allen'));
    assert.ok(areExactSamePersonName('Alvarez, Tammy', 'Tammy alvarez'));
    assert.ok(areExactSamePersonName('Alden, Beth', 'Beth Alden'));
    assert.ok(areExactSamePersonName('Bennett, Darren', 'Darren Bennett'));

    // Nicknames vs full names are conservatively NOT merged to prevent incorrect assumptions
    assert.equal(areExactSamePersonName('Abbott, Kimberly', 'Kim Abbott'), false);
    assert.equal(areExactSamePersonName('Bennett, Jacqueline', 'Jackie Bennett'), false);
    assert.equal(areExactSamePersonName('Abbott, Charles', 'Chuck Abbott'), false);
    assert.equal(areExactSamePersonName('Alvarez, Tammy', 'armando alvarez'), false);
  });
});

describe('Tabular Cartesian Excel export unit test', () => {
  const sampleCarpoolData = {
    eventId: '1957',
    meta: {
      id: '1957',
      title: 'Lassen Volcanic Campout',
      location: 'Manzanita Lake Campground',
      start: '10/02/2026 7:00 AM',
      end: '10/04/2026 3:00 PM',
    },
    drivers: [
      {
        name: 'Clark, Alison',
        phone: '925-555-0199',
        seats: 4, // 3 passenger seats
        attending: 'Y',
        drivingToFrom: 'Both',
        comment: 'Taking Maya and Clara',
        registeredVehicle: 'Subaru Outback 2022',
        claimedScoutsTo: ['Larson, Maya', 'Allen, Clara'],
        claimedScoutsFrom: ['Larson, Maya', 'Allen, Clara'],
        isCompliant: true,
      },
      {
        name: 'Kendrick, David',
        phone: '925-555-0188',
        seats: 3, // 2 passenger seats
        attending: 'Y',
        drivingToFrom: 'To',
        comment: 'Driving TO only',
        registeredVehicle: 'Ford F-150',
        claimedScoutsTo: ['Kendrick, Luke'],
        claimedScoutsFrom: [],
        isCompliant: false,
      },
    ],
    scouts: [
      {
        name: 'Larson, Maya',
        patrol: 'Sun Bear',
        permissionGiven: 'Yes',
        medicalNeeded: 'None',
        parentNames: 'Nadia Larson',
        parentPhone: '925-555-1111',
        age: '13',
        grade: '8',
      },
      {
        name: 'Allen, Clara',
        patrol: 'Sun Bear',
        permissionGiven: 'Yes',
        medicalNeeded: 'A B',
        parentNames: 'Hannah Allen',
        parentPhone: '925-555-2222',
        age: '12',
        grade: '7',
      },
      {
        name: 'Kendrick, Luke',
        patrol: 'Gator',
        permissionGiven: 'Yes',
        medicalNeeded: 'None',
        parentNames: 'David Kendrick',
        parentPhone: '925-555-0188',
        age: '14',
        grade: '9',
      },
      {
        name: 'Unassigned, Sam',
        patrol: 'Gator',
        permissionGiven: 'No',
        medicalNeeded: 'B',
        parentNames: 'Alex Unassigned',
        parentPhone: '925-555-3333',
        age: '11',
        grade: '6',
      },
    ],
    adults: [],
  };

  it('generates a tabular Excel workbook with standard default columns (excluding comments)', async () => {
    const { buildTabularWorkbook, STANDARD_TABULAR_COLUMNS } = await import('../excel-export.js');
    const workbook = await buildTabularWorkbook(sampleCarpoolData, null, null, {
      columns: STANDARD_TABULAR_COLUMNS,
      splitTripLegs: true,
      includeOpenSeats: true,
      includeUnassigned: true,
    });

    const sheet = workbook.getWorksheet('Carpool Tabular');
    assert.ok(sheet, 'Should create Carpool Tabular worksheet');

    // Headers in row 1
    const row1 = sheet.getRow(1);
    assert.equal(row1.getCell(1).value, 'Trip Leg');
    assert.equal(row1.getCell(2).value, 'Driver Name');
    assert.equal(row1.getCell(STANDARD_TABULAR_COLUMNS.length).value, 'Booster Plan');

    // Verify comments are not in standard columns
    const headerValues = [];
    row1.eachCell(cell => headerValues.push(cell.value));
    assert.ok(!headerValues.includes('Driver Comment'), 'Standard default must not include Driver Comment');
    assert.ok(!headerValues.includes('Rider Attendance Comment'), 'Standard default must not include Rider Attendance Comment');
  });

  it('generates discrete TO and FROM rows when splitTripLegs is true', async () => {
    const { buildTabularWorkbook } = await import('../excel-export.js');
    const workbook = await buildTabularWorkbook(sampleCarpoolData, null, null, {
      splitTripLegs: true,
      includeOpenSeats: true,
      includeUnassigned: true,
    });

    const sheet = workbook.getWorksheet('Carpool Tabular');
    const tripLegColIdx = 1; // Trip Leg is first column in default

    const tripLegs = [];
    sheet.eachRow((row, rowNumber) => {
      if (rowNumber > 1) {
        tripLegs.push(row.getCell(tripLegColIdx).value);
      }
    });

    assert.ok(tripLegs.includes('TO'), 'Should have TO rows');
    assert.ok(tripLegs.includes('FROM'), 'Should have FROM rows');
    assert.ok(!tripLegs.includes('Both'), 'Should not have "Both" rows when splitTripLegs is true');
  });

  it('coalesces identical rides into "Both" when splitTripLegs is false', async () => {
    const { buildTabularWorkbook } = await import('../excel-export.js');
    const workbook = await buildTabularWorkbook(sampleCarpoolData, null, null, {
      splitTripLegs: false,
      includeOpenSeats: true,
      includeUnassigned: true,
    });

    const sheet = workbook.getWorksheet('Carpool Tabular');
    const tripLegs = [];
    sheet.eachRow((row, rowNumber) => {
      if (rowNumber > 1) {
        tripLegs.push(row.getCell(1).value);
      }
    });

    assert.ok(tripLegs.includes('Both'), 'Should have "Both" rows when splitTripLegs is false');
    assert.ok(tripLegs.includes('TO only'), 'Should have "TO only" for Kendrick David who only drives TO');
  });

  it('generates open seat rows and unassigned scout rows', async () => {
    const { buildTabularWorkbook } = await import('../excel-export.js');
    const workbook = await buildTabularWorkbook(sampleCarpoolData, null, null, {
      columns: ['trip_leg', 'adult_name', 'rider_name'],
      splitTripLegs: true,
      includeOpenSeats: true,
      includeUnassigned: true,
    });

    const sheet = workbook.getWorksheet('Carpool Tabular');
    const riderNames = [];
    const driverNames = [];

    sheet.eachRow((row, rowNumber) => {
      if (rowNumber > 1) {
        driverNames.push(row.getCell(2).value);
        riderNames.push(row.getCell(3).value);
      }
    });

    assert.ok(riderNames.includes('[Open Seat]'), 'Should contain [Open Seat] rows for unused capacity');
    assert.ok(driverNames.includes('(Unassigned)'), 'Should contain (Unassigned) rows for unassigned scouts');
    assert.ok(riderNames.some(r => r && r.includes('Unassigned, Sam')), 'Sam Unassigned should appear in unassigned rows');
  });

  it('applies custom working state from coordinator page', async () => {
    const { buildTabularWorkbook } = await import('../excel-export.js');

    const customState = {
      title: 'Custom Lassen 2026',
      toDrivers: [
        {
          name: 'Clark, Alison',
          seats: 3,
          riders: [{ name: 'Custom, ScoutA', type: 'scout' }],
        },
      ],
      fromDrivers: [
        {
          name: 'Clark, Alison',
          seats: 3,
          riders: [{ name: 'Custom, ScoutA', type: 'scout' }],
        },
      ],
      unassignedScouts: [],
    };

    const workbook = await buildTabularWorkbook(sampleCarpoolData, null, customState, {
      columns: ['trip_leg', 'adult_name', 'rider_name'],
      splitTripLegs: false,
      includeOpenSeats: false,
      includeUnassigned: false,
    });

    const sheet = workbook.getWorksheet('Carpool Tabular');
    const riderNames = [];
    sheet.eachRow((row, rowNumber) => {
      if (rowNumber > 1) {
        riderNames.push(row.getCell(3).value);
      }
    });

    assert.ok(riderNames.includes('Custom, ScoutA'), 'Should export riders from customState');
  });

  it('resolves scout attributes on driver rows and prevents duplicate unassigned rows when names use "First Last"', async () => {
    const { buildTabularWorkbook } = await import('../excel-export.js');

    const testCarpool = {
      meta: { title: 'Lassen Volcanic 2026' },
      drivers: [
        {
          name: 'Clark, Alison',
          attending: 'Y',
          seats: 4,
          drivingToFrom: 'Both',
          // Driver comment parsing yields First Last or objects with originalName
          claimedScoutsTo: [
            { name: 'Maya Larson', originalName: 'Larson, Maya', status: 'confirmed' },
            { name: 'Clara Allen', originalName: 'Allen, Clara', status: 'confirmed' },
          ],
          claimedScoutsFrom: [
            { name: 'Maya Larson', originalName: 'Larson, Maya', status: 'confirmed' },
            { name: 'Clara Allen', originalName: 'Allen, Clara', status: 'confirmed' },
          ],
        },
      ],
      scouts: [
        {
          name: 'Larson, Maya',
          patrol: 'Sun Bear',
          parentNames: 'Nadia Larson',
          parentPhone: '925-555-1111',
          age: '13',
          grade: '8',
          rank: 'First Class',
        },
        {
          name: 'Allen, Clara',
          patrol: 'Sun Bear',
          parentNames: 'Hannah Allen',
          parentPhone: '925-555-2222',
          age: '12',
          grade: '7',
          rank: 'Second Class',
        },
        {
          name: 'Unassigned, Sam',
          patrol: 'Gator',
          parentNames: 'Alex Unassigned',
          parentPhone: '925-555-3333',
          age: '11',
          grade: '6',
          rank: 'Scout',
        },
      ],
      adults: [],
    };

    const workbook = await buildTabularWorkbook(testCarpool, null, null, {
      columns: [
        'trip_leg',
        'adult_name',
        'rider_name',
        'rider_patrol',
        'rider_parent_names',
        'rider_parent_phone',
        'rider_age',
        'rider_grade',
        'rider_rank',
      ],
      splitTripLegs: true,
      includeOpenSeats: true,
      includeUnassigned: true,
    });

    const sheet = workbook.getWorksheet('Carpool Tabular');
    const rows = [];
    sheet.eachRow((row, rowNumber) => {
      if (rowNumber > 1) {
        rows.push({
          leg: row.getCell(1).value,
          driver: row.getCell(2).value,
          rider: row.getCell(3).value,
          patrol: row.getCell(4).value,
          parentNames: row.getCell(5).value,
          parentPhone: row.getCell(6).value,
          age: row.getCell(7).value,
          grade: row.getCell(8).value,
          rank: row.getCell(9).value,
        });
      }
    });

    // 1. Check Maya on driver row
    const mayaDriverRow = rows.find(r => r.driver && r.driver.includes('Clark') && r.rider.includes('Larson, Maya'));
    assert.ok(mayaDriverRow, 'Maya Larson must appear on a driver row');
    assert.equal(mayaDriverRow.patrol, 'Sun Bear', 'Patrol must be populated on driver row');
    assert.equal(mayaDriverRow.parentNames, 'Nadia Larson', 'Parent names must be populated on driver row');
    assert.equal(mayaDriverRow.parentPhone, '925-555-1111', 'Parent phone must be populated on driver row');
    assert.equal(mayaDriverRow.age, '13', 'Age must be populated on driver row');
    assert.equal(mayaDriverRow.grade, '8', 'Grade must be populated on driver row');
    assert.equal(mayaDriverRow.rank, 'First Class', 'Rank must be populated on driver row');

    // 2. Check Clara on driver row
    const claraDriverRow = rows.find(r => r.driver && r.driver.includes('Clark') && r.rider.includes('Allen, Clara'));
    assert.ok(claraDriverRow, 'Clara Allen must appear on a driver row');
    assert.equal(claraDriverRow.patrol, 'Sun Bear');
    assert.equal(claraDriverRow.parentNames, 'Hannah Allen');

    // 3. Check unassigned rows
    const unassignedRows = rows.filter(r => r.driver === '(Unassigned)');
    assert.equal(unassignedRows.length, 2, 'Should have exactly 2 unassigned rows (1 for TO, 1 for FROM for Sam Unassigned)');
    unassignedRows.forEach(ur => {
      assert.ok(ur.rider.includes('Unassigned, Sam'), 'Only Sam Unassigned should appear in unassigned rows');
      assert.ok(!ur.rider.includes('Larson'), 'Assigned scout Maya Larson must NOT appear in unassigned rows');
      assert.ok(!ur.rider.includes('Allen'), 'Assigned scout Clara Allen must NOT appear in unassigned rows');
    });
  });

  it('includes Booster Plan column in both Carpool and Standard Tabular Excel exports', async () => {
    const { buildCarpoolWorkbook, buildTabularWorkbook, STANDARD_TABULAR_COLUMNS } = await import('../excel-export.js');
    const sampleData = {
      eventId: '9100',
      meta: { title: 'Redwoods Spring Trip', start: '04/10/2027', end: '04/12/2027', location: 'Big Basin' },
      stats: { totalAttendingScouts: 1, assignedScoutsCount: 1, unassignedScoutsCount: 0, seatBalance: 1 },
      drivers: [{
        name: 'Leader, Pat',
        phone: '925-555-0100',
        attending: 'Y',
        seats: 3,
        drivingToFrom: 'Both',
        claimedScouts: [{ name: 'Scout, Riley' }],
      }],
      scouts: [{
        name: 'Scout, Riley',
        patrol: 'Fox',
        boosterStatus: 'needs_booster',
        swimTest: 'Swimmer',
      }],
      adults: [{ name: 'Leader, Pat' }],
    };
    const carpoolWb = await buildCarpoolWorkbook(sampleData);
    const scoutSheet = carpoolWb.getWorksheet('Scout roster');
    assert.equal(scoutSheet.getCell('F1').value, 'Booster Plan');
    assert.equal(scoutSheet.getCell('F2').value, 'Needs Booster');

    const tabWb = await buildTabularWorkbook(sampleData, null, null, { columns: STANDARD_TABULAR_COLUMNS });
    const tabSheet = tabWb.getWorksheet('Carpool Tabular');
    const hdrRow = tabSheet.getRow(1).values;
    const boosterColIdx = hdrRow.indexOf('Booster Plan');
    assert.ok(boosterColIdx > 0, 'Standard tabular export should include Booster Plan column');
    assert.equal(tabSheet.getRow(2).getCell(boosterColIdx).value, 'Needs Booster');
  });
});

