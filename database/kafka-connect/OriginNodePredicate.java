package org.fiatgodx.kafka.connect;

import java.util.Map;
import java.util.Set;
import org.apache.kafka.common.config.ConfigDef;
import org.apache.kafka.connect.connector.ConnectRecord;
import org.apache.kafka.connect.data.Struct;
import org.apache.kafka.connect.transforms.predicates.Predicate;

/**
 * Fail-closed origin filter for Debezium source records.
 *
 * The connector config names this class as a Kafka Connect predicate and wraps
 * it in the Filter SMT:
 *
 *   transforms.filterOrigin.type=org.apache.kafka.connect.transforms.Filter
 *   transforms.filterOrigin.predicate=isOtherOrigin
 *   predicates.isOtherOrigin.type=org.fiatgodx.kafka.connect.OriginNodePredicate
 *   predicates.isOtherOrigin.origin.node=windows
 *
 * A record is dropped when its origin_node is null, unknown, or not this
 * node's value. Debezium source records carry that value inside the change
 * envelope (after.origin_node for create/update, before.origin_node for
 * delete); a flat record with a top-level origin_node is accepted too. A
 * missing or invalid local-node configuration drops everything rather than
 * risking a duplicate event being applied.
 */
public final class OriginNodePredicate<R extends ConnectRecord<R>> implements Predicate<R> {
    static final String ORIGIN_NODE_CONFIG = "origin.node";
    private static final String LEGACY_ORIGIN_NODE_CONFIG = "drop.origin.node";
    private static final Set<String> KNOWN_NODES = Set.of("windows", "linux", "x10");

    private String localNode;

    @Override
    public ConfigDef config() {
        return new ConfigDef().define(
                ORIGIN_NODE_CONFIG,
                ConfigDef.Type.STRING,
                null,
                ConfigDef.Importance.HIGH,
                "Local origin node: windows, linux or x10");
    }

    @Override
    public void configure(Map<String, ?> configs) {
        Object configured = configs.get(ORIGIN_NODE_CONFIG);
        if (configured == null) {
            // Compatibility with the earlier config key.
            configured = configs.get(LEGACY_ORIGIN_NODE_CONFIG);
        }
        localNode = configured == null ? null : configured.toString();
    }

    @Override
    public boolean test(R record) {
        return record == null || shouldDrop(originOf(record.value()));
    }

    /**
     * Whether a record from {@code originNode} must be filtered out: true means
     * the Filter SMT drops it. Unknown or missing origins drop, and an
     * unconfigured or unknown local node drops everything, so a mistake can
     * never let another node's event through. Public so the decision can be
     * exercised without constructing a ConnectRecord.
     */
    public boolean shouldDrop(String originNode) {
        if (originNode == null || !KNOWN_NODES.contains(originNode)) {
            return true;
        }
        if (localNode == null || !KNOWN_NODES.contains(localNode)) {
            return true;
        }
        return !originNode.equals(localNode);
    }

    private static String textOf(Object value) {
        return value == null ? null : value.toString();
    }

    private static String originOf(Object value) {
        if (value instanceof Struct) {
            Struct struct = (Struct) value;
            if (struct.schema() == null) {
                return null;
            }
            if (struct.schema().field("origin_node") != null) {
                return textOf(struct.get("origin_node"));
            }
            for (String key : new String[] {"payload", "after", "before"}) {
                if (struct.schema().field(key) != null) {
                    String origin = originOf(struct.get(key));
                    if (origin != null) {
                        return origin;
                    }
                }
            }
            return null;
        }

        if (value instanceof Map<?, ?>) {
            Map<?, ?> map = (Map<?, ?>) value;
            if (map.containsKey("origin_node")) {
                return textOf(map.get("origin_node"));
            }
            for (String key : new String[] {"payload", "after", "before"}) {
                if (map.containsKey(key)) {
                    String origin = originOf(map.get(key));
                    if (origin != null) {
                        return origin;
                    }
                }
            }
            return null;
        }

        return null;
    }

    @Override
    public void close() {
        // No resources to release.
    }
}
