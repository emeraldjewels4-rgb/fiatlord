package org.fiatgodx.kafka.connect;

import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertTrue;

import java.util.LinkedHashMap;
import java.util.Map;
import org.apache.kafka.connect.data.Schema;
import org.apache.kafka.connect.data.SchemaBuilder;
import org.apache.kafka.connect.data.Struct;
import org.apache.kafka.connect.source.SourceRecord;
import org.junit.jupiter.api.Test;

class OriginNodePredicateTest {
    private static OriginNodePredicate<SourceRecord> predicateFor(String node) {
        OriginNodePredicate<SourceRecord> predicate = new OriginNodePredicate<>();
        predicate.configure(Map.of("origin.node", node));
        return predicate;
    }

    private static SourceRecord recordWith(Object value) {
        return new SourceRecord(
                Map.of("table", "ledger_entries"),
                Map.of("offset", 1L),
                "fiatgodx.test.ledger_entries",
                null,
                null,
                null,
                null,
                value);
    }

    private static Map<String, Object> map(Object... pairs) {
        Map<String, Object> result = new LinkedHashMap<>();
        for (int i = 0; i < pairs.length; i += 2) {
            result.put((String) pairs[i], pairs[i + 1]);
        }
        return result;
    }

    private static Map<String, Object> flat(String originNode) {
        return map("origin_node", originNode, "amount", "1.0000");
    }

    @Test
    void flatRecordKeepsOnlyTheLocalOrigin() {
        for (String node : new String[] {"windows", "linux", "x10"}) {
            OriginNodePredicate<SourceRecord> predicate = predicateFor(node);
            assertFalse(predicate.test(recordWith(flat(node))), node + " must keep its own flat record");
            for (String other : new String[] {"windows", "linux", "x10"}) {
                if (!other.equals(node)) {
                    assertTrue(predicate.test(recordWith(flat(other))), node + " must drop " + other);
                }
            }
        }
    }

    @Test
    void debeziumCreateEnvelopeUsesAfterOrigin() {
        Map<String, Object> envelope = map(
                "payload",
                map(
                        "op", "c",
                        "before", null,
                        "after", flat("linux")));
        assertFalse(predicateFor("linux").test(recordWith(envelope)));
        assertTrue(predicateFor("windows").test(recordWith(envelope)));
        assertTrue(predicateFor("x10").test(recordWith(envelope)));
    }

    @Test
    void debeziumDeleteEnvelopeUsesBeforeOriginWhenAfterIsNull() {
        Map<String, Object> envelope = map(
                "payload",
                map(
                        "op", "d",
                        "before", flat("x10"),
                        "after", null));
        assertFalse(predicateFor("x10").test(recordWith(envelope)));
        assertTrue(predicateFor("linux").test(recordWith(envelope)));
        assertTrue(predicateFor("windows").test(recordWith(envelope)));
    }

    @Test
    void structEnvelopeUsesAfterAndBeforeOrigin() {
        Schema rowSchema = SchemaBuilder.struct()
                .optional()
                .field("origin_node", Schema.OPTIONAL_STRING_SCHEMA)
                .build();
        Schema envelopeSchema = SchemaBuilder.struct()
                .optional()
                .field("before", rowSchema)
                .field("after", rowSchema)
                .build();
        Struct row = new Struct(rowSchema).put("origin_node", "linux");

        Struct createEnvelope = new Struct(envelopeSchema)
                .put("before", null)
                .put("after", row);
        assertFalse(predicateFor("linux").test(recordWith(createEnvelope)));
        assertTrue(predicateFor("windows").test(recordWith(createEnvelope)));

        Struct deleteEnvelope = new Struct(envelopeSchema)
                .put("before", row)
                .put("after", null);
        assertFalse(predicateFor("linux").test(recordWith(deleteEnvelope)));
        assertTrue(predicateFor("x10").test(recordWith(deleteEnvelope)));
    }

    @Test
    void missingUnknownOriginOrInvalidLocalNodeDropsTheRecord() {
        assertTrue(predicateFor("linux").test(recordWith(map("amount", "1.0000"))));
        assertTrue(predicateFor("linux").test(recordWith(flat("unknown"))));
        assertTrue(predicateFor("linux").test(recordWith(flat(null))));
        assertTrue(predicateFor("unknown").test(recordWith(flat("linux"))));
        OriginNodePredicate<SourceRecord> unconfigured = new OriginNodePredicate<>();
        assertTrue(unconfigured.test(recordWith(flat("linux"))));
    }
}
