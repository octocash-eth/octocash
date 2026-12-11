// SPDX-License-Identifier: MIT
pragma solidity =0.8.34;

import {Test, Vm} from "@forge-std/Test.sol";
import {IERC20} from "@forge-std/interfaces/IERC20.sol";
import {ISignatureTransfer} from "@permit2/interfaces/ISignatureTransfer.sol";

import {GnosisSettler} from "../lib/0x-settler/src/chains/Gnosis/TakerSubmitted.sol";
import {ISettlerActions} from "../lib/0x-settler/src/ISettlerActions.sol";
import {ISettlerBase} from "../lib/0x-settler/src/interfaces/ISettlerBase.sol";
import {ALLOWANCE_HOLDER} from "../lib/0x-settler/src/allowanceholder/IAllowanceHolder.sol";
import {TooMuchSlippage} from "../lib/0x-settler/src/core/SettlerErrors.sol";

interface ITransmuter {
    function withdraw(uint256 amount) external;
    function deposit(uint256 amount) external;
}

interface ICurveInt128 {
    function exchange(int128 i, int128 j, uint256 dx, uint256 minDy) external returns (uint256);
}

interface IERC677 {
    function transferAndCall(address to, uint256 value, bytes calldata data) external returns (bool);
}

interface IOmnibridge {
    function relayTokens(address token, address receiver, uint256 value) external;
}

/// Fork tests of the Octocash Gnosis Settler against live Gnosis state.
/// RPC: GNOSIS_RPC_URL (default https://rpc.gnosischain.com). Block: GNOSIS_FORK_BLOCK
/// (default pinned below so the fork cache is reused between runs).
contract GnosisSettlerTest is Test {
    uint256 constant DEFAULT_FORK_BLOCK = 49_737_000;

    // Tokens
    IERC20 constant WXDAI = IERC20(0xe91D153E0b41518A2Ce8Dd3D7944Fa863463a97d);
    IERC20 constant USDC_E = IERC20(0x2a22f9c3b484c3629090FeED35F17Ff8F88f76F0);
    IERC20 constant USDC_ON_XDAI = IERC20(0xDDAfbb505ad214D7b80b1f830fcCc89B60fb7A83);
    IERC20 constant SDAI = IERC20(0xaf204776c7245bF4147c2612BF6e5972Ee483701);
    IERC20 constant GNO = IERC20(0x9C58BAcC331c9aa871AFD802DB6379a98e80CEdb);

    // Bridge
    address constant USDC_TRANSMUTER = 0x0392A2F5Ac47388945D8c84212469F545fAE52B2;
    address constant HOME_OMNIBRIDGE = 0xf6A78083ca3e2a662D6dd1703c939c8aCE2e268d;
    address constant HOME_AMB = 0x75Df5AF045d91108662D8080fD1FEFAd6aA0bb59;
    address constant FOREIGN_OMNIBRIDGE = 0x88ad09518695c6c3712AC10a214bE5109a655671;

    // Curve pools (app/data/swap-venues.ts)
    address constant CURVE_X3 = 0x7f90122BF0700F9E7e1F688fe926940E8839F353; // WXDAI, USDC (legacy), USDT
    address constant CURVE_USDCE_SDAI = 0x4a053d86BccCdFB6f85c46B38C5873129212dc1F; // USDC.e, sDAI

    // Ethereum counterparts of the bridged Gnosis tokens
    address constant MAINNET_USDC = 0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48;
    address constant MAINNET_GNO = 0x6810e776880C02933D47DB1b9fc05908e5386b96;

    // Foreign mediator call for tokens native to Ethereum
    bytes4 constant HANDLE_NATIVE_TOKENS = bytes4(keccak256("handleNativeTokens(address,address,uint256)"));
    uint256 constant USDC_MIN_BRIDGED = 98e6;

    // app/data/settler.ts
    address constant FEE_WALLET = 0x6b3CffBfBeba292b1E588DA438d5D172Ee89387D;
    uint256 constant FEE_PPM = 1_000;
    uint256 constant PPM = 1_000_000;

    // Fork ids (upstream uniswapV3ForkId / sushiswapV3ForkId)
    uint8 constant UNISWAP_V3 = 0;
    uint8 constant SUSHI_V3 = 2;

    uint160 constant SQRT_PRICE_LIMIT_ZERO_FOR_ONE = 4295128740;
    uint160 constant SQRT_PRICE_LIMIT_ONE_FOR_ZERO = 1461446703485210103287273052203988822378723970341;

    bytes32 constant USER_REQUEST_FOR_SIGNATURE = keccak256("UserRequestForSignature(bytes32,bytes)");
    bytes32 constant TOKENS_BRIDGING_INITIATED = keccak256("TokensBridgingInitiated(address,address,uint256,bytes32)");

    event GitCommit(bytes20 indexed);

    GnosisSettler settler;
    address taker = makeAddr("taker");
    address receiver = makeAddr("receiver");

    function setUp() public {
        vm.createSelectFork(
            vm.envOr("GNOSIS_RPC_URL", string("https://rpc.gnosischain.com")),
            vm.envOr("GNOSIS_FORK_BLOCK", DEFAULT_FORK_BLOCK)
        );
        assertEq(block.chainid, 100);
        settler = new GnosisSettler(bytes20(0));
    }

    // ------------------------------------------------------------------ tests

    function test_deploys_emitsGitCommit() public {
        bytes20 commit = bytes20(0x1234567890123456789012345678901234567890);
        vm.expectEmit(true, false, false, false);
        emit GitCommit(commit);
        GnosisSettler s = new GnosisSettler(commit);
        assertGt(address(s).code.length, 0);
    }

    function test_allowanceHolderSwap_v3_withMinimum() public {
        uint256 amountIn = 100e6;
        uint256 minOut = 99e18;
        deal(address(USDC_E), taker, amountIn);

        bytes[] memory actions = new bytes[](2);
        actions[0] = _transferFrom(USDC_E, amountIn);
        actions[1] = _v3(address(settler), USDC_E, UNISWAP_V3, 100, WXDAI, 0);

        _exec(USDC_E, amountIn, actions, ISettlerBase.AllowedSlippage(payable(receiver), WXDAI, minOut));

        assertGe(WXDAI.balanceOf(receiver), minOut, "receiver got the minimum");
        _assertDust(USDC_E);
        _assertDust(WXDAI);
    }

    function test_allowanceHolderSwap_sushiV3() public {
        uint256 amountIn = 100e18;
        // sDAI trades above 1 xDAI; anything over 70 sDAI per 100 WXDAI shows the pool was used.
        uint256 minOut = 70e18;
        deal(address(WXDAI), taker, amountIn);

        bytes[] memory actions = new bytes[](2);
        actions[0] = _transferFrom(WXDAI, amountIn);
        actions[1] = _v3(address(settler), WXDAI, SUSHI_V3, 500, SDAI, 0);

        _exec(WXDAI, amountIn, actions, ISettlerBase.AllowedSlippage(payable(receiver), SDAI, minOut));

        assertGe(SDAI.balanceOf(receiver), minOut, "receiver got the minimum");
        _assertDust(WXDAI);
        _assertDust(SDAI);
    }

    function test_swapFeeTransmuteRelay_usdc() public {
        uint256 feeBefore = USDC_E.balanceOf(FEE_WALLET);

        Vm.Log[] memory logs = _swapFeeTransmuteRelay(abi.encodePacked(receiver));

        (address token, uint256 value) = _bridged(logs);
        assertEq(token, address(USDC_ON_XDAI), "bridged token");
        assertGe(value, USDC_MIN_BRIDGED, "bridged at least the minimum");
        _assertMediatorCall(logs, MAINNET_USDC, receiver, value);
        assertGt(USDC_E.balanceOf(FEE_WALLET), feeBefore, "fee paid");
        _assertDust(WXDAI);
        _assertDust(USDC_E);
        _assertDust(USDC_ON_XDAI);
    }

    /// The Omnibridge reads the receiver from the first 20 bytes of `transferAndCall` data, so an
    /// ABI-encoded (left-padded) receiver bridges to a different address.
    function test_swapFeeTransmuteRelay_abiEncodedReceiver_misroutes() public {
        Vm.Log[] memory logs = _swapFeeTransmuteRelay(abi.encode(receiver));

        (, uint256 value) = _bridged(logs);
        (, address token, address recipient, uint256 amount) = _mediatorCall(logs);
        assertEq(token, MAINNET_USDC, "mainnet token");
        assertEq(amount, value, "mediator value");
        assertTrue(recipient != receiver, "padded receiver is not the receiver");
        assertEq(recipient, address(bytes20(abi.encode(receiver))), "first 20 bytes of the data");
    }

    function test_relayTokens_directTwin() public {
        uint256 amountIn = 1e18;
        deal(address(GNO), taker, amountIn);

        bytes[] memory actions = new bytes[](2);
        actions[0] = _transferFrom(GNO, amountIn);
        actions[1] = abi.encodeCall(
            ISettlerActions.BASIC,
            (
                address(GNO),
                PPM,
                HOME_OMNIBRIDGE,
                68,
                abi.encodeCall(IOmnibridge.relayTokens, (address(GNO), receiver, 0))
            )
        );

        vm.recordLogs();
        _exec(GNO, amountIn, actions, ISettlerBase.AllowedSlippage(payable(address(0)), IERC20(address(0)), 0));
        Vm.Log[] memory logs = vm.getRecordedLogs();

        (address token, uint256 value) = _bridged(logs);
        assertEq(token, address(GNO), "bridged token");
        // Settler keeps 1 wei of every token it spends (SafeTransferLib.fastSpendableBalance).
        assertEq(value, amountIn - 1, "bridged all but the kept wei");
        _assertMediatorCall(logs, MAINNET_GNO, receiver, value);
        _assertDust(GNO);
    }

    function test_curve_usdceToSdai_withMinimum() public {
        uint256 amountIn = 100e6;
        // sDAI trades above 1 USDC; anything over 70 sDAI per 100 USDC.e shows the pool was used.
        uint256 minOut = 70e18;
        deal(address(USDC_E), taker, amountIn);

        bytes[] memory actions = new bytes[](2);
        actions[0] = _transferFrom(USDC_E, amountIn);
        actions[1] = _curve(USDC_E, CURVE_USDCE_SDAI, 0, 1, minOut);

        _exec(USDC_E, amountIn, actions, ISettlerBase.AllowedSlippage(payable(receiver), SDAI, minOut));

        assertGe(SDAI.balanceOf(receiver), minOut, "receiver got the minimum");
        _assertDust(USDC_E);
        _assertDust(SDAI);
    }

    function test_curve_revertsBelowMinimum() public {
        uint256 amountIn = 100e6;
        deal(address(USDC_E), taker, amountIn);

        bytes[] memory actions = new bytes[](2);
        actions[0] = _transferFrom(USDC_E, amountIn);
        actions[1] = _curve(USDC_E, CURVE_USDCE_SDAI, 0, 1, 1_000e18);

        vm.startPrank(taker);
        USDC_E.approve(address(ALLOWANCE_HOLDER), amountIn);
        bytes memory data = abi.encodeCall(
            settler.execute,
            (ISettlerBase.AllowedSlippage(payable(address(0)), IERC20(address(0)), 0), actions, bytes32(0))
        );
        vm.expectRevert();
        ALLOWANCE_HOLDER.exec(address(settler), address(USDC_E), amountIn, payable(address(settler)), data);
        vm.stopPrank();
    }

    /// USDC.e -> legacy USDC (transmuter withdraw, 1:1) -> WXDAI (Curve x3): how USDC.e reaches x3.
    function test_transmuterWithdraw_thenCurveX3() public {
        uint256 amountIn = 100e6;
        uint256 minOut = 99e18;
        deal(address(USDC_E), taker, amountIn);

        bytes[] memory actions = new bytes[](3);
        actions[0] = _transferFrom(USDC_E, amountIn);
        actions[1] = _transmute(USDC_E, ITransmuter.withdraw.selector);
        actions[2] = _curve(USDC_ON_XDAI, CURVE_X3, 1, 0, minOut);

        uint256 gasBefore = gasleft();
        _exec(USDC_E, amountIn, actions, ISettlerBase.AllowedSlippage(payable(receiver), WXDAI, minOut));
        emit log_named_uint("gas: transferFrom + withdraw + curve x3", gasBefore - gasleft());

        assertGe(WXDAI.balanceOf(receiver), minOut, "receiver got the minimum");
        _assertDust(USDC_E);
        _assertDust(USDC_ON_XDAI);
        _assertDust(WXDAI);
    }

    /// WXDAI -> legacy USDC (Curve x3) -> USDC.e (transmuter deposit, 1:1).
    function test_curveX3_thenTransmuterDeposit() public {
        uint256 amountIn = 100e18;
        uint256 minOut = 99e6;
        deal(address(WXDAI), taker, amountIn);

        bytes[] memory actions = new bytes[](3);
        actions[0] = _transferFrom(WXDAI, amountIn);
        actions[1] = _curve(WXDAI, CURVE_X3, 0, 1, minOut);
        actions[2] = _transmute(USDC_ON_XDAI, ITransmuter.deposit.selector);

        _exec(WXDAI, amountIn, actions, ISettlerBase.AllowedSlippage(payable(receiver), USDC_E, minOut));

        assertGe(USDC_E.balanceOf(receiver), minOut, "receiver got the minimum");
        _assertDust(WXDAI);
        _assertDust(USDC_ON_XDAI);
        _assertDust(USDC_E);
    }

    /// The transmuter is exactly 1:1 both ways: Settler's spendable balance in, the same amount out.
    function test_transmuter_isOneToOne_bothWays() public {
        uint256 amountIn = 1_000e6;
        deal(address(USDC_ON_XDAI), taker, amountIn);

        bytes[] memory actions = new bytes[](2);
        actions[0] = _transferFrom(USDC_ON_XDAI, amountIn);
        actions[1] = _transmute(USDC_ON_XDAI, ITransmuter.deposit.selector);
        uint256 gasBefore = gasleft();
        _exec(USDC_ON_XDAI, amountIn, actions, ISettlerBase.AllowedSlippage(payable(receiver), USDC_E, 0));
        emit log_named_uint("gas: transferFrom + deposit + payout", gasBefore - gasleft());
        // Settler keeps 1 wei of the token it sells and 1 wei of the token it pays out.
        assertApproxEqAbs(USDC_E.balanceOf(receiver), amountIn, 2, "deposit paid out 1:1");

        address taker2 = makeAddr("taker2");
        address receiver2 = makeAddr("receiver2");
        deal(address(USDC_E), taker2, amountIn);
        actions[0] = _transferFrom(USDC_E, amountIn);
        actions[1] = _transmute(USDC_E, ITransmuter.withdraw.selector);
        address saved = taker;
        taker = taker2;
        _exec(USDC_E, amountIn, actions, ISettlerBase.AllowedSlippage(payable(receiver2), USDC_ON_XDAI, 0));
        taker = saved;
        assertApproxEqAbs(USDC_ON_XDAI.balanceOf(receiver2), amountIn, 2, "withdraw paid out 1:1");
        _assertDust(USDC_E);
        _assertDust(USDC_ON_XDAI);
    }

    function test_revertsBelowMinimum() public {
        uint256 amountIn = 100e6;
        deal(address(USDC_E), taker, amountIn);

        bytes[] memory actions = new bytes[](2);
        actions[0] = _transferFrom(USDC_E, amountIn);
        actions[1] = _v3(receiver, USDC_E, UNISWAP_V3, 100, WXDAI, type(uint256).max);

        vm.startPrank(taker);
        USDC_E.approve(address(ALLOWANCE_HOLDER), amountIn);
        bytes memory data = abi.encodeCall(
            settler.execute,
            (ISettlerBase.AllowedSlippage(payable(address(0)), IERC20(address(0)), 0), actions, bytes32(0))
        );
        vm.expectPartialRevert(TooMuchSlippage.selector);
        ALLOWANCE_HOLDER.exec(address(settler), address(USDC_E), amountIn, payable(address(settler)), data);
        vm.stopPrank();
    }

    // ---------------------------------------------------------------- helpers

    /// WXDAI -> USDC.e (Uniswap V3), Octocash fee, USDC.e -> legacy USDC (transmuter), then
    /// `transferAndCall` into the Omnibridge with `receiverData`.
    function _swapFeeTransmuteRelay(bytes memory receiverData) internal returns (Vm.Log[] memory logs) {
        uint256 amountIn = 100e18;
        deal(address(WXDAI), taker, amountIn);

        bytes[] memory actions = new bytes[](5);
        actions[0] = _transferFrom(WXDAI, amountIn);
        actions[1] = _v3(address(settler), WXDAI, UNISWAP_V3, 100, USDC_E, USDC_MIN_BRIDGED);
        actions[2] = abi.encodeCall(
            ISettlerActions.BASIC,
            (address(USDC_E), FEE_PPM, address(USDC_E), 36, abi.encodeCall(IERC20.transfer, (FEE_WALLET, 0)))
        );
        actions[3] = abi.encodeCall(
            ISettlerActions.BASIC, (address(USDC_E), PPM, USDC_TRANSMUTER, 4, abi.encodeCall(ITransmuter.withdraw, (0)))
        );
        actions[4] = abi.encodeCall(
            ISettlerActions.BASIC,
            (
                address(USDC_ON_XDAI),
                PPM,
                address(USDC_ON_XDAI),
                36,
                abi.encodeCall(IERC677.transferAndCall, (HOME_OMNIBRIDGE, 0, receiverData))
            )
        );

        vm.recordLogs();
        _exec(WXDAI, amountIn, actions, ISettlerBase.AllowedSlippage(payable(address(0)), IERC20(address(0)), 0));
        logs = vm.getRecordedLogs();
    }

    /// Decodes the single AMB request to Ethereum and returns the call the foreign mediator will
    /// execute. AMB v2 layout: messageId(32) | sender(20) | executor(20) | gasLimit(4)
    /// | sourceChainIdLength(1) | destinationChainIdLength(1) | dataType(1) | sourceChainId
    /// | destinationChainId | data.
    function _mediatorCall(Vm.Log[] memory logs)
        internal
        pure
        returns (bytes4 selector, address token, address recipient, uint256 value)
    {
        assertEq(_count(logs, HOME_AMB, USER_REQUEST_FOR_SIGNATURE), 1, "one AMB message");
        bytes memory encoded;
        for (uint256 i; i < logs.length; ++i) {
            if (logs[i].emitter == HOME_AMB && logs[i].topics[0] == USER_REQUEST_FOR_SIGNATURE) {
                encoded = abi.decode(logs[i].data, (bytes));
            }
        }
        assertEq(address(bytes20(_slice(encoded, 32, 20))), HOME_OMNIBRIDGE, "AMB sender");
        assertEq(address(bytes20(_slice(encoded, 52, 20))), FOREIGN_OMNIBRIDGE, "AMB executor");
        uint256 dataAt = 79 + uint8(encoded[76]) + uint8(encoded[77]);
        bytes memory data = _slice(encoded, dataAt, encoded.length - dataAt);
        selector = bytes4(data);
        (token, recipient, value) = abi.decode(_slice(data, 4, data.length - 4), (address, address, uint256));
    }

    function _assertMediatorCall(Vm.Log[] memory logs, address token, address recipient, uint256 value) internal pure {
        (bytes4 selector, address gotToken, address gotRecipient, uint256 gotValue) = _mediatorCall(logs);
        assertEq(selector, HANDLE_NATIVE_TOKENS, "mediator call is handleNativeTokens");
        assertEq(gotToken, token, "mainnet token");
        assertEq(gotRecipient, recipient, "recipient on Ethereum");
        assertEq(gotValue, value, "mediator value");
    }

    function _slice(bytes memory b, uint256 start, uint256 len) internal pure returns (bytes memory out) {
        out = new bytes(len);
        for (uint256 i; i < len; ++i) {
            out[i] = b[start + i];
        }
    }

    function _transferFrom(IERC20 token, uint256 amount) internal view returns (bytes memory) {
        return abi.encodeCall(
            ISettlerActions.TRANSFER_FROM,
            (
                address(settler),
                ISignatureTransfer.PermitTransferFrom(
                    ISignatureTransfer.TokenPermissions(address(token), amount), 0, block.timestamp + 1 hours
                ),
                bytes("")
            )
        );
    }

    /// Same packing as app/lib/routing/settler-actions.ts `v3Action`:
    /// tokenIn | u8 forkId | u24 fee | u160 sqrtPriceLimit | tokenOut
    function _v3(address recipient, IERC20 tokenIn, uint8 forkId, uint24 fee, IERC20 tokenOut, uint256 minOut)
        internal
        pure
        returns (bytes memory)
    {
        bool zeroForOne = address(tokenIn) < address(tokenOut);
        bytes memory path = abi.encodePacked(
            tokenIn, forkId, fee, zeroForOne ? SQRT_PRICE_LIMIT_ZERO_FOR_ONE : SQRT_PRICE_LIMIT_ONE_FOR_ZERO, tokenOut
        );
        return abi.encodeCall(ISettlerActions.UNISWAPV3, (recipient, PPM, path, minOut));
    }

    /// Same encoding as app/lib/routing/settler-actions.ts `curveAction` (int128 pools): Settler
    /// approves the pool and patches dx at byte 68.
    function _curve(IERC20 sellToken, address pool, int128 i, int128 j, uint256 minOut)
        internal
        pure
        returns (bytes memory)
    {
        return abi.encodeCall(
            ISettlerActions.BASIC,
            (address(sellToken), PPM, pool, 68, abi.encodeCall(ICurveInt128.exchange, (i, j, 0, minOut)))
        );
    }

    /// Same encoding as app/lib/routing/settler-actions.ts `transmuterAction`: Settler approves the
    /// transmuter and patches the amount at byte 4.
    function _transmute(IERC20 sellToken, bytes4 selector) internal pure returns (bytes memory) {
        return abi.encodeCall(
            ISettlerActions.BASIC, (address(sellToken), PPM, USDC_TRANSMUTER, 4, abi.encodeWithSelector(selector, 0))
        );
    }

    function _exec(IERC20 token, uint256 amount, bytes[] memory actions, ISettlerBase.AllowedSlippage memory slippage)
        internal
    {
        vm.startPrank(taker);
        token.approve(address(ALLOWANCE_HOLDER), amount);
        ALLOWANCE_HOLDER.exec(
            address(settler),
            address(token),
            amount,
            payable(address(settler)),
            abi.encodeCall(settler.execute, (slippage, actions, bytes32(0)))
        );
        vm.stopPrank();
    }

    /// Settler may keep 1 wei of a token it touched; anything more is stranded value.
    function _assertDust(IERC20 token) internal view {
        assertLe(token.balanceOf(address(settler)), 1, "Settler holds no more than 1 wei");
    }

    function _count(Vm.Log[] memory logs, address emitter, bytes32 topic) internal pure returns (uint256 n) {
        for (uint256 i; i < logs.length; ++i) {
            if (logs[i].emitter == emitter && logs[i].topics[0] == topic) ++n;
        }
    }

    function _bridged(Vm.Log[] memory logs) internal view returns (address token, uint256 value) {
        uint256 found;
        for (uint256 i; i < logs.length; ++i) {
            if (logs[i].emitter != HOME_OMNIBRIDGE || logs[i].topics[0] != TOKENS_BRIDGING_INITIATED) continue;
            token = address(uint160(uint256(logs[i].topics[1])));
            assertEq(address(uint160(uint256(logs[i].topics[2]))), address(settler), "bridged by Settler");
            value = abi.decode(logs[i].data, (uint256));
            ++found;
        }
        assertEq(found, 1, "one TokensBridgingInitiated");
    }
}
