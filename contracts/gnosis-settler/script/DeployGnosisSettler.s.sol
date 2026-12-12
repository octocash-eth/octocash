// SPDX-License-Identifier: MIT
pragma solidity =0.8.34;

import {Script, console} from "@forge-std/Script.sol";

import {GnosisSettler} from "../lib/0x-settler/src/chains/Gnosis/TakerSubmitted.sol";

/// Deploys the Gnosis Settler. GIT_COMMIT is the 20-byte fork commit the bytecode was built from;
/// the constructor emits it as `GitCommit`.
contract DeployGnosisSettler is Script {
    function run() external returns (GnosisSettler settler) {
        bytes memory commit = vm.envBytes("GIT_COMMIT");
        require(commit.length == 20, "GIT_COMMIT must be 20 bytes");
        require(block.chainid == 100, "Gnosis only");

        vm.broadcast();
        settler = new GnosisSettler(bytes20(commit));

        console.log("GnosisSettler", address(settler));
        console.log("codehash");
        console.logBytes32(keccak256(address(settler).code));
    }
}
