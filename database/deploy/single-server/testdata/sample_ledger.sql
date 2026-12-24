-- Sample MariaDB/phpMyAdmin dump for migrate_ledger.py tests.
-- It has the two ledger tables plus an unrelated table to ignore.

SET SQL_MODE = "NO_AUTO_VALUE_ON_ZERO";
START TRANSACTION;
SET time_zone = "+00:00";

/*!40101 SET NAMES utf8mb4 */;

--
-- Database: `fiatgodx_sample`
--

CREATE TABLE `accounts` (
  `id` bigint(20) UNSIGNED NOT NULL,
  `address` char(42) NOT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

INSERT INTO `accounts` (`id`, `address`) VALUES
(1, '0xe8ef02914a02505ee6f8bbde00c9f6350a30c100'),
(2, '0x299c3611e39566363faece98ff7a2472399d67f3');

-- --------------------------------------------------------

CREATE TABLE `ledger_entries` (
  `id` bigint(20) NOT NULL AUTO_INCREMENT,
  `origin_node` enum('windows','linux','x10') NOT NULL,
  `amount` decimal(19,4) NOT NULL,
  `timestamp` datetime NOT NULL,
  PRIMARY KEY (`id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

--
-- Dumping data for table `ledger_entries`
--

INSERT INTO `ledger_entries` (`id`, `origin_node`, `amount`, `timestamp`) VALUES
(1, 'windows', '100.0000', '2026-12-01 10:00:00'),
(2, 'linux', '25.5000', '2026-12-01 10:05:00'),
(3, 'x10', '12.5000', '2026-12-01 10:10:00'),
(4, 'x10', '-2.2500', '2026-12-01 10:15:00'),
(7, 'windows', '0.2500', '2026-12-01 10:20:00');

-- --------------------------------------------------------

CREATE TABLE `cached_balance` (
  `origin_node` enum('windows','linux','x10') NOT NULL,
  `balance` decimal(19,4) NOT NULL DEFAULT 0.0000,
  `updated_at` datetime NOT NULL,
  PRIMARY KEY (`origin_node`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

--
-- Dumping data for table `cached_balance`
--

INSERT INTO `cached_balance` (`origin_node`, `balance`, `updated_at`) VALUES
('windows', '100.2500', '2026-12-01 10:20:05'),
('linux', '25.5000', '2026-12-01 10:05:01'),
('x10', '10.2500', '2026-12-01 10:15:02');

COMMIT;
