import { describe, expect, it } from "vitest";

import {
  serializeAcademicSession,
  serializeFaculty,
  serializeInstitutionProfile,
} from "../../../modules/institution/institution.serializer.js";

const NOW = new Date("2027-01-01T05:00:00.000Z");

describe("institution serialisers (F-09–F-12 wire shape)", () => {
  it("emits snake_case profile with structure counts", () => {
    const wire = serializeInstitutionProfile(
      {
        id: "11111111-1111-4111-8111-111111111111",
        name: "University of Lagos",
        code_slug: "UNILAG",
        country: "Nigeria",
        timezone_iana: "Africa/Lagos",
        primary_contact_name: "ICT Admin",
        primary_contact_email: "ict@unilag.edu.ng",
        primary_contact_phone: null,
        account_status: "ACTIVE",
        created_at: NOW,
        updated_at: NOW,
      },
      {
        faculty_count: 1,
        department_count: 2,
        programme_count: 3,
        academic_session_count: 1,
      },
    );
    expect(wire.timezone_iana).toBe("Africa/Lagos");
    expect(wire.structure.programme_count).toBe(3);
    expect(wire.created_at_utc).toBe("2027-01-01T05:00:00.000Z");
  });

  it("emits faculty with active department count", () => {
    const wire = serializeFaculty(
      {
        id: "22222222-2222-4222-8222-222222222222",
        institution_id: "11111111-1111-4111-8111-111111111111",
        name: "Faculty of Engineering",
        code: "ENG",
        description: null,
        status: "ACTIVE",
        created_at: NOW,
        updated_at: NOW,
      },
      4,
    );
    expect(wire).toMatchObject({ code: "ENG", active_departments_count: 4 });
  });

  it("emits session calendar dates and closure fields", () => {
    const wire = serializeAcademicSession(
      {
        id: "33333333-3333-4333-8333-333333333333",
        institution_id: "11111111-1111-4111-8111-111111111111",
        session_label: "2026/2027",
        start_date: new Date("2026-10-01T00:00:00.000Z"),
        end_date: new Date("2027-07-31T00:00:00.000Z"),
        status: "CLOSED",
        closed_at: NOW,
        closed_by_user_id: "44444444-4444-4444-8444-444444444444",
        created_at: NOW,
        updated_at: NOW,
      },
      "Africa/Lagos",
    );
    expect(wire.start_date).toBe("2026-10-01");
    expect(wire.end_date).toBe("2027-07-31");
    expect(wire.institution_timezone).toBe("Africa/Lagos");
    expect(wire.closed_at_utc).toBe("2027-01-01T05:00:00.000Z");
  });
});
